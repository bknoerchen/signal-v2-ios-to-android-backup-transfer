import { createHash, createCipheriv, createHmac, randomBytes, hkdfSync } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import protobuf from 'protobufjs';

let exportDir = process.argv[2] || './work/01-ios-export';
const outBaseDir = process.argv[3] || './work/03-converted-backup';
const passFile = process.argv[4] || './work/key.txt';

if (!existsSync(join(exportDir, 'main.jsonl')) && existsSync(exportDir)) {
  const entries = (await readdir(exportDir)).filter(e => !e.startsWith('.'));
  if (entries.length === 1 && existsSync(join(exportDir, entries[0], 'main.jsonl'))) {
    exportDir = join(exportDir, entries[0]);
  }
}

const root = await protobuf.load(fileURLToPath(new URL('./backup.proto', import.meta.url)));
const BackupInfo = root.lookupType('signal.backup.BackupInfo');
const Frame = root.lookupType('signal.backup.Frame');

const INT64_TYPES = new Set(['int64', 'uint64', 'sint64', 'fixed64', 'sfixed64']);

function fixTypes(type, obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(v => fixTypes(type, v));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const field = type.fields[k];
    if (!field) {
      out[k] = v;
      continue;
    }
    if (field.type === 'bytes' && typeof v === 'string') {
      out[k] = Buffer.from(v, 'base64');
    } else if (INT64_TYPES.has(field.type) && typeof v === 'string') {
      out[k] = protobuf.util.Long.fromString(v, field.type.startsWith('u'));
    } else if (field.resolvedType && field.resolvedType.values && typeof v === 'string') {
      out[k] = field.resolvedType.values[v] ?? 0;
    } else if (field.resolvedType && field.resolvedType.fields) {
      out[k] = Array.isArray(v)
        ? v.map(item => fixTypes(field.resolvedType, item))
        : fixTypes(field.resolvedType, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const fileIndex = new Map();
const srcFilesRoot = join(exportDir, 'files');
if (existsSync(srcFilesRoot)) {
  for (const sub of await readdir(srcFilesRoot)) {
    const subPath = join(srcFilesRoot, sub);
    for (const fname of await readdir(subPath).catch(() => [])) {
      const hashHex = fname.split('.')[0].toLowerCase();
      fileIndex.set(hashHex, join(subPath, fname));
    }
  }
}
console.log(`Indexed ${fileIndex.size} media files from ${srcFilesRoot}`);

const mediaList = new Set();
const copyTasks = [];

function processMediaPointers(obj) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach(processMediaPointers);
    return;
  }
  if (obj.pointer && obj.pointer.locatorInfo && obj.pointer.locatorInfo.plaintextHash) {
    const h = Buffer.from(obj.pointer.locatorInfo.plaintextHash, 'base64').toString('hex').toLowerCase();
    if (fileIndex.has(h)) {
      obj.wasDownloaded = true;
    }
  }
  if (obj.locatorInfo && typeof obj.locatorInfo === 'object') {
    const hasHashOrCdn = Boolean(obj.locatorInfo.plaintextHash || obj.locatorInfo.transitCdnKey);
    if (hasHashOrCdn && !obj.locatorInfo.key) {
      obj.locatorInfo.key = randomBytes(64).toString('base64');
    }
    if (obj.locatorInfo.plaintextHash) {
      const ptHashBuf = Buffer.from(obj.locatorInfo.plaintextHash, 'base64');
      const ptHashHex = ptHashBuf.toString('hex').toLowerCase();
      const srcFile = fileIndex.get(ptHashHex);
      if (srcFile) {
        let localKeyBuf = obj.locatorInfo.localKey
          ? Buffer.from(obj.locatorInfo.localKey, 'base64')
          : randomBytes(64);
        if (localKeyBuf.length !== 64) {
          localKeyBuf = randomBytes(64);
        }
        obj.locatorInfo.localKey = localKeyBuf.toString('base64');
        const localName = createHash('sha256').update(Buffer.concat([ptHashBuf, localKeyBuf])).digest('hex');
        if (!mediaList.has(localName)) {
          mediaList.add(localName);
          copyTasks.push({ srcFile, localName, localKeyBuf });
        }
      }
    }
  }
  for (const v of Object.values(obj)) {
    processMediaPointers(v);
  }
}

function encodeDelimited(buffers) {
  const chunks = [];
  for (const buf of buffers) {
    let len = buf.length;
    const varint = [];
    while (len > 0x7f) {
      varint.push((len & 0x7f) | 0x80);
      len >>>= 7;
    }
    varint.push(len);
    chunks.push(Buffer.from(varint), buf);
  }
  return Buffer.concat(chunks);
}

const records = [];
let lineNo = 0;
const rl = createInterface({ input: createReadStream(join(exportDir, 'main.jsonl')), crlfDelay: Infinity });

for await (const line of rl) {
  if (!line.trim()) continue;
  lineNo++;
  const raw = JSON.parse(line);
  if (lineNo === 1) {
    if (!raw.mediaRootBackupKey) {
      raw.mediaRootBackupKey = randomBytes(32).toString('base64');
    }
    const fixed = fixTypes(BackupInfo, raw);
    const err = BackupInfo.verify(fixed);
    if (err) throw new Error(`BackupInfo verify error: ${err}`);
    records.push(Buffer.from(BackupInfo.encode(BackupInfo.create(fixed)).finish()));
  } else {
    if (raw.account && !raw.account.profileKey) {
      raw.account.profileKey = randomBytes(32).toString('base64');
    }
    if (raw.recipient && raw.recipient.group && !raw.recipient.group.masterKey) {
      raw.recipient.group.masterKey = randomBytes(32).toString('base64');
    }
    if (raw.chatItem && raw.chatItem.stickerMessage && raw.chatItem.stickerMessage.sticker && !raw.chatItem.stickerMessage.sticker.packKey) {
      raw.chatItem.stickerMessage.sticker.packKey = randomBytes(32).toString('base64');
    }
    if (raw.installedStickerPack && !raw.installedStickerPack.packKey) {
      raw.installedStickerPack.packKey = randomBytes(32).toString('base64');
    }
    processMediaPointers(raw);
    const fixed = fixTypes(Frame, raw);
    const err = Frame.verify(fixed);
    if (err) throw new Error(`Frame line ${lineNo} verify error: ${err}`);
    records.push(Buffer.from(Frame.encode(Frame.create(fixed)).finish()));
  }
}

console.log(`Encoded ${records.length} records (${mediaList.size} linked media files).`);

const passText = readFileSync(passFile, 'utf8')
  .trim()
  .replace(/#/g, 'o')
  .replace(/=/g, '0')
  .replace(/[^a-zA-Z0-9]/g, '')
  .toLowerCase();

if (passText.length !== 64) {
  throw new Error(`Normalized recovery key must be 64 characters (got ${passText.length}). Check ${passFile}.`);
}

const stamp = new Date().toISOString().replace(/\..+/, '').replace('T', '-').replace(/:/g, '-');
const snapDir = join(outBaseDir, `signal-backup-${stamp}`);
await mkdir(snapDir, { recursive: true });
await mkdir(join(outBaseDir, 'files'), { recursive: true });

const backupKey = Buffer.from(hkdfSync('sha256', Buffer.from(passText, 'ascii'), Buffer.alloc(0), Buffer.from('20240801_SIGNAL_BACKUP_KEY'), 32));
const backupId = randomBytes(16);
const metadataKey = Buffer.from(hkdfSync('sha256', backupKey, Buffer.alloc(0), Buffer.from('20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY'), 32));

const metaIv = randomBytes(12);
const metaCipher = createCipheriv('aes-256-ctr', metadataKey, Buffer.concat([metaIv, Buffer.alloc(4)]));
const ctBackupId = Buffer.concat([metaCipher.update(backupId), metaCipher.final()]);
const innerMeta = Buffer.concat([
  Buffer.from([0x0a, metaIv.length]), metaIv,
  Buffer.from([0x12, ctBackupId.length]), ctBackupId,
]);
const properMetadata = Buffer.concat([Buffer.from([0x12, innerMeta.length]), innerMeta]);
await writeFile(join(snapDir, 'metadata'), properMetadata);

const msgInfo = Buffer.concat([Buffer.from('20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:'), backupId]);
const msgKeyMaterial = Buffer.from(hkdfSync('sha256', backupKey, Buffer.alloc(0), msgInfo, 64));
const hmacKey = msgKeyMaterial.subarray(0, 32);
const aesKey = msgKeyMaterial.subarray(32, 64);

const compressed = gzipSync(encodeDelimited(records));
const iv = randomBytes(16);
const cipher = createCipheriv('aes-256-cbc', aesKey, iv);
const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
const body = Buffer.concat([iv, encrypted]);
const mac = createHmac('sha256', hmacKey).update(body).digest();
await writeFile(join(snapDir, 'main'), Buffer.concat([body, mac]));

const filesListBuf = encodeDelimited([...mediaList].map(m => Buffer.concat([Buffer.from([0x0a, m.length]), Buffer.from(m, 'utf8')])));
await writeFile(join(snapDir, 'files'), filesListBuf);

console.log(`Encrypting ${copyTasks.length} media files into V2 format (64B localKey: 0..32 AES, 32..64 HMAC)...`);
for (const { srcFile, localName, localKeyBuf } of copyTasks) {
  const mAesKey = localKeyBuf.subarray(0, 32);
  const mHmacKey = localKeyBuf.subarray(32, 64);

  const plainBytes = await readFile(srcFile);
  const mIv = randomBytes(16);
  const mCipher = createCipheriv('aes-256-cbc', mAesKey, mIv);
  const mEnc = Buffer.concat([mCipher.update(plainBytes), mCipher.final()]);
  const mBody = Buffer.concat([mIv, mEnc]);
  const mMac = createHmac('sha256', mHmacKey).update(mBody).digest();

  const dst = join(outBaseDir, 'files', localName.slice(0, 2), localName);
  await mkdir(join(outBaseDir, 'files', localName.slice(0, 2)), { recursive: true });
  await writeFile(dst, Buffer.concat([mBody, mMac]));
}

console.log('Done! Snapshot created at:', snapDir);
