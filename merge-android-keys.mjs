import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile, cp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createDecipheriv, createCipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import protobuf from 'protobufjs';

function findSnapshot(baseDir) {
  if (!existsSync(baseDir)) return null;
  if (existsSync(join(baseDir, 'main'))) return baseDir;
  for (const sub of [baseDir, join(baseDir, 'SignalBackups')]) {
    if (!existsSync(sub)) continue;
    const hit = readdirSync(sub).filter(d => d.startsWith('signal-backup-')).sort().pop();
    if (hit) return join(sub, hit);
  }
  return null;
}

const convertedSnapDir = process.argv[2] || findSnapshot('./work/03-converted-backup');
const syncedDeviceSnapDir = process.argv[3] || findSnapshot('./work/02-android-sync-backup');
const passFile = process.argv[4] || './work/key.txt';
const outSignalBackupsDir = process.argv[5] || './work/04-final-backup/SignalBackups';

if (!convertedSnapDir || !syncedDeviceSnapDir || !existsSync(passFile)) {
  console.error('Missing required inputs in ./work/ (or pass explicit paths: node merge-android-keys.mjs <convertedSnapDir> <syncedDeviceSnapDir> <passFile> <outSignalBackupsDir>)');
  process.exit(1);
}

const root = await protobuf.load(fileURLToPath(new URL('./backup.proto', import.meta.url)));
const Frame = root.lookupType('signal.backup.Frame');

function norm(p) {
  const normalized = readFileSync(p, 'utf8')
    .trim()
    .replace(/#/g, 'o')
    .replace(/=/g, '0')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
  if (normalized.length !== 64) {
    throw new Error(`Normalized recovery key must be 64 characters (got ${normalized.length}). Check ${p}.`);
  }
  return normalized;
}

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

function readMain(snapDir, keyFile) {
  const backupKey = Buffer.from(hkdfSync('sha256', Buffer.from(norm(keyFile), 'ascii'), Buffer.alloc(0), Buffer.from('20240801_SIGNAL_BACKUP_KEY'), 32));
  const meta = readFileSync(join(snapDir, 'metadata'));
  const f2 = parseMsg(meta).find(f => f.field === 2 && f.wire === 2).value;
  const sub = parseMsg(f2);
  const ivMeta = sub.find(f => f.field === 1 && f.wire === 2).value;
  const ctId = sub.find(f => f.field === 2 && f.wire === 2).value;
  const metaKey = Buffer.from(hkdfSync('sha256', backupKey, Buffer.alloc(0), Buffer.from('20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY'), 32));
  const dMeta = createDecipheriv('aes-256-ctr', metaKey, Buffer.concat([ivMeta, Buffer.alloc(4)]));
  const backupId = Buffer.concat([dMeta.update(ctId), dMeta.final()]);
  const mat = Buffer.from(hkdfSync('sha256', backupKey, Buffer.alloc(0), Buffer.concat([Buffer.from('20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:'), backupId]), 64));
  const main = readFileSync(join(snapDir, 'main'));
  const hmacKey = mat.subarray(0, 32);
  const aesKey = mat.subarray(32, 64);
  const body = main.subarray(0, -32);
  const expectedMac = main.subarray(-32);
  const actualMac = createHmac('sha256', hmacKey).update(body).digest();
  if (!timingSafeEqual(expectedMac, actualMac)) {
    throw new Error(`HMAC verification failed for ${join(snapDir, 'main')} (wrong recovery key or corrupted backup).`);
  }
  const dMain = createDecipheriv('aes-256-cbc', aesKey, body.subarray(0, 16));
  const plain = gunzipSync(Buffer.concat([dMain.update(body.subarray(16)), dMain.final()]));
  const recs = [];
  let off = 0;
  while (off < plain.length) {
    const l = readVarint(plain, off); off = l.off;
    recs.push(plain.subarray(off, off + l.val));
    off += l.val;
  }
  return { recs, backupKey, backupId, metadata: meta };
}

const source = readMain(convertedSnapDir, passFile);
const target = readMain(syncedDeviceSnapDir, passFile);

// Locate the AccountData frame from the synced Android backup
const targetAccountRec = target.recs.slice(1).find(recBuf => {
  const f = Frame.decode(recBuf);
  return Boolean(f.account);
});
if (!targetAccountRec) {
  throw new Error('Could not find AccountData frame in synced Android backup.');
}

// Extract real group masterKeys by group title from the synced Android backup
const groupByTitle = new Map();
for (let i = 1; i < target.recs.length; i++) {
  const f = Frame.decode(target.recs[i]);
  if (f.recipient?.group?.masterKey?.length === 32) {
    const title = f.recipient.group.snapshot?.title?.title?.trim();
    if (title) groupByTitle.set(title, f.recipient.group);
  }
}

let matchedGroups = 0;
const updatedSourceFrames = source.recs.slice(1)
  .filter(recBuf => !Frame.decode(recBuf).account)
  .map(recBuf => {
    const f = Frame.decode(recBuf);
    if (f.recipient?.group) {
      const title = f.recipient.group.snapshot?.title?.title?.trim();
      if (title && groupByTitle.has(title)) {
        const g = groupByTitle.get(title);
        f.recipient.group.masterKey = Buffer.from(g.masterKey);
        if (g.snapshot) f.recipient.group.snapshot = g.snapshot;
        matchedGroups++;
        return Buffer.from(Frame.encode(f).finish());
      } else if (f.recipient.group.snapshot) {
        f.recipient.group.snapshot.avatarUrl = '';
        return Buffer.from(Frame.encode(f).finish());
      }
    }
    return recBuf;
  });

console.log(`Matched and injected ${matchedGroups} real group masterKeys (from ${groupByTitle.size} synced groups).`);

const combined = [target.recs[0], targetAccountRec, ...updatedSourceFrames];

const stamp = new Date().toISOString().replace(/\..+/, '').replace('T', '-').replace(/:/g, '-');
const outSnap = join(outSignalBackupsDir, `signal-backup-${stamp}`);
await mkdir(outSnap, { recursive: true });

const chunks = combined.map(r => {
  let len = r.length, v = [];
  while (len > 0x7f) { v.push((len & 0x7f) | 0x80); len >>>= 7; }
  v.push(len);
  return Buffer.concat([Buffer.from(v), r]);
});
const compressed = gzipSync(Buffer.concat(chunks));
const mat = Buffer.from(hkdfSync('sha256', target.backupKey, Buffer.alloc(0), Buffer.concat([Buffer.from('20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:'), target.backupId]), 64));
const iv = randomBytes(16);
const cipher = createCipheriv('aes-256-cbc', mat.subarray(32, 64), iv);
const body = Buffer.concat([iv, cipher.update(compressed), cipher.final()]);
const mac = createHmac('sha256', mat.subarray(0, 32)).update(body).digest();

await writeFile(join(outSnap, 'main'), Buffer.concat([body, mac]));
await writeFile(join(outSnap, 'metadata'), target.metadata);
await writeFile(join(outSnap, 'files'), readFileSync(join(convertedSnapDir, 'files')));

const srcFilesDir = join(dirname(convertedSnapDir), 'files');
if (existsSync(srcFilesDir)) {
  await cp(srcFilesDir, join(outSignalBackupsDir, 'files'), { recursive: true });
} else {
  await mkdir(join(outSignalBackupsDir, 'files'), { recursive: true });
}

console.log('ULTIMATE_POCO built at:', outSnap);
