import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createDecipheriv, hkdfSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import protobuf from 'protobufjs';

function readVarint(buf, off) {
  let val = 0, shift = 0, b;
  do { b = buf[off++]; val |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
  return { val, off };
}

function parseMsg(buf) {
  const fields = [];
  let off = 0;
  while (off < buf.length) {
    const tag = readVarint(buf, off); off = tag.off;
    const field = tag.val >>> 3, wire = tag.val & 7;
    if (wire === 0) { const v = readVarint(buf, off); off = v.off; fields.push({ field, wire, value: v.val }); }
    else if (wire === 2) { const l = readVarint(buf, off); off = l.off; fields.push({ field, wire, value: buf.subarray(off, off + l.val) }); off += l.val; }
    else break;
  }
  return fields;
}

function decryptSnapshot(snapDir, normalizedKey) {
  const backupKey = Buffer.from(hkdfSync('sha256', Buffer.from(normalizedKey, 'ascii'), Buffer.alloc(0), Buffer.from('20240801_SIGNAL_BACKUP_KEY'), 32));
  const meta = readFileSync(join(snapDir, 'metadata'));
  const sub = parseMsg(parseMsg(meta).find(f => f.field === 2 && f.wire === 2).value);
  const ivMeta = sub.find(f => f.field === 1 && f.wire === 2).value;
  const ctId = sub.find(f => f.field === 2 && f.wire === 2).value;
  const metaKey = Buffer.from(hkdfSync('sha256', backupKey, Buffer.alloc(0), Buffer.from('20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY'), 32));
  const dMeta = createDecipheriv('aes-256-ctr', metaKey, Buffer.concat([ivMeta, Buffer.alloc(4)]));
  const backupId = Buffer.concat([dMeta.update(ctId), dMeta.final()]);
  const mat = Buffer.from(hkdfSync('sha256', backupKey, Buffer.alloc(0), Buffer.concat([Buffer.from('20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:'), backupId]), 64));
  const main = readFileSync(join(snapDir, 'main'));
  const dMain = createDecipheriv('aes-256-cbc', mat.subarray(32, 64), main.subarray(0, 16));
  const plain = gunzipSync(Buffer.concat([dMain.update(main.subarray(16, -32)), dMain.final()]));
  const recs = [];
  let off = 0;
  while (off < plain.length) {
    const l = readVarint(plain, off); off = l.off;
    recs.push(plain.subarray(off, off + l.val));
    off += l.val;
  }
  return recs;
}

test('jsonl-to-v2 and merge-android-keys end-to-end with synthetic data', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'signal-v2-test-'));
  try {
    // 64 chars after normalization (# -> o, = -> 0, spaces/uppercase stripped)
    const rawKey = 'ABCD EFGH IJKL MNOP QRST UVWX YZ12 3456 7890 #=ab cdef ghij klmn opqr stuv wxyz';
    const normalizedKey = rawKey.trim().replace(/#/g, 'o').replace(/=/g, '0').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    assert.equal(normalizedKey.length, 64);

    const keyFile = join(workDir, 'key.txt');
    writeFileSync(keyFile, rawKey);

    // 1. Synthetic iOS export with 1 media file, 1 matched group, 1 unmatched group
    const iosDir = join(workDir, '01-ios-export');
    const mediaBytes = Buffer.from('synthetic-image-payload');
    const ptHash = createHash('sha256').update(mediaBytes).digest();
    const ptHashHex = ptHash.toString('hex');
    mkdirSync(join(iosDir, 'files', ptHashHex.slice(0, 2)), { recursive: true });
    writeFileSync(join(iosDir, 'files', ptHashHex.slice(0, 2), `${ptHashHex}.bin`), mediaBytes);

    const iosLines = [
      JSON.stringify({ version: '1', backupTimeMs: '1700000000000' }),
      JSON.stringify({ account: { givenName: 'iOSUser' } }),
      JSON.stringify({ recipient: { id: '1', group: { snapshot: { title: { title: 'Test Group' }, avatarUrl: 'https://example.com/matched.jpg' } } } }),
      JSON.stringify({ recipient: { id: '2', group: { snapshot: { title: { title: 'Unmatched Group' }, avatarUrl: 'https://example.com/unmatched.jpg' } } } }),
      JSON.stringify({
        chatItem: {
          chatId: '1',
          authorId: '1',
          dateSent: '1700000001000',
          standardMessage: {
            attachments: [{ pointer: { locatorInfo: { plaintextHash: ptHash.toString('base64') } } }]
          }
        }
      })
    ];
    writeFileSync(join(iosDir, 'main.jsonl'), iosLines.join('\n') + '\n');

    const convDir = join(workDir, '03-converted');
    execFileSync('node', ['jsonl-to-v2.mjs', iosDir, convDir, keyFile], { stdio: 'pipe' });

    const convSnap = join(convDir, readdirSync(convDir).find(d => d.startsWith('signal-backup-')));
    assert.ok(existsSync(join(convSnap, 'main')));
    assert.ok(existsSync(join(convSnap, 'metadata')));
    assert.ok(existsSync(join(convSnap, 'files')));

    // 2. Synthetic Android-synced export with real AccountData + real group masterKey
    const androidSrcDir = join(workDir, '02-android-src');
    mkdirSync(androidSrcDir, { recursive: true });
    const realMasterKey = Buffer.alloc(32, 0x42);
    const androidLines = [
      JSON.stringify({ version: '1', backupTimeMs: '1700000005000' }),
      JSON.stringify({ account: { givenName: 'AndroidUser' } }),
      JSON.stringify({ recipient: { id: '10', group: { masterKey: realMasterKey.toString('base64'), snapshot: { title: { title: 'Test Group' } } } } })
    ];
    writeFileSync(join(androidSrcDir, 'main.jsonl'), androidLines.join('\n') + '\n');

    const androidConvDir = join(workDir, '02-android-sync');
    execFileSync('node', ['jsonl-to-v2.mjs', androidSrcDir, androidConvDir, keyFile], { stdio: 'pipe' });
    const androidSnap = join(androidConvDir, readdirSync(androidConvDir).find(d => d.startsWith('signal-backup-')));

    // 3. Merge Android keys into converted iOS backup
    const finalSignalBackupsDir = join(workDir, '04-final', 'SignalBackups');
    execFileSync('node', ['merge-android-keys.mjs', convSnap, androidSnap, keyFile, finalSignalBackupsDir], { stdio: 'pipe' });

    const finalSnap = join(finalSignalBackupsDir, readdirSync(finalSignalBackupsDir).find(d => d.startsWith('signal-backup-')));
    const recs = decryptSnapshot(finalSnap, normalizedKey);

    const root = await protobuf.load('./backup.proto');
    const Frame = root.lookupType('signal.backup.Frame');
    const frames = recs.slice(1).map(r => Frame.decode(r));

    const accountFrame = frames.find(f => f.account);
    assert.equal(accountFrame.account.givenName, 'AndroidUser');

    const matchedGroup = frames.find(f => f.recipient?.group?.snapshot?.title?.title === 'Test Group');
    assert.deepEqual(Buffer.from(matchedGroup.recipient.group.masterKey), realMasterKey);

    const unmatchedGroup = frames.find(f => f.recipient?.group?.snapshot?.title?.title === 'Unmatched Group');
    assert.equal(unmatchedGroup.recipient.group.snapshot.avatarUrl, '');

    const chatFrame = frames.find(f => f.chatItem?.standardMessage?.attachments?.length);
    assert.equal(chatFrame.chatItem.standardMessage.attachments[0].wasDownloaded, true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
