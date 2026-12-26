import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createDecipheriv, hkdfSync } from 'node:crypto';
import { createRequire } from 'node:module';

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

const snapDir = process.argv[2] || findSnapshot('./work/04-final-backup');
const passFile = process.argv[3] || './work/key.txt';

if (!snapDir || !existsSync(passFile)) {
  console.error('Usage: node validate-backup.mjs [snapshotDir] [keyFile] (defaults to ./work/04-final-backup and ./work/key.txt)');
  process.exit(1);
}

const require = createRequire(import.meta.url);
const native = require('@signalapp/libsignal-client/testing');
if (!native.OnlineBackupValidator_New) {
  throw new Error('OnlineBackupValidator not found in @signalapp/libsignal-client/testing');
}

const passText = readFileSync(passFile, 'utf8')
  .trim().replace(/#/g, 'o').replace(/=/g, '0').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
const backupKey = Buffer.from(hkdfSync('sha256', Buffer.from(passText, 'ascii'), Buffer.alloc(0), Buffer.from('20240801_SIGNAL_BACKUP_KEY'), 32));

const readVarint = (b, o) => { let v = 0, s = 0, c; do { c = b[o++]; v |= (c & 0x7f) << s; s += 7; } while (c & 0x80); return { v, o }; };
const parseMsg = (b) => { let r = [], o = 0; while (o < b.length) { let t = readVarint(b, o); o = t.o; let f = t.v >>> 3, w = t.v & 7; if (w === 0) { let v = readVarint(b, o); o = v.o; r.push({ f, w, v: v.v }); } else if (w === 2) { let l = readVarint(b, o); o = l.o; r.push({ f, w, v: b.subarray(o, o + l.v) }); o += l.v; } else break; } return r; };

const meta = readFileSync(join(snapDir, 'metadata'));
const sub = parseMsg(parseMsg(meta).find(x => x.f === 2 && x.w === 2).v);
const metaKey = Buffer.from(hkdfSync('sha256', backupKey, Buffer.alloc(0), Buffer.from('20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY'), 32));
const dMeta = createDecipheriv('aes-256-ctr', metaKey, Buffer.concat([sub.find(x => x.f === 1).v, Buffer.alloc(4)]));
const backupId = Buffer.concat([dMeta.update(sub.find(x => x.f === 2).v), dMeta.final()]);

const mat = Buffer.from(hkdfSync('sha256', backupKey, Buffer.alloc(0), Buffer.concat([Buffer.from('20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:'), backupId]), 64));
const main = readFileSync(join(snapDir, 'main'));
const dMain = createDecipheriv('aes-256-cbc', mat.subarray(32, 64), main.subarray(0, 16));
const plain = gunzipSync(Buffer.concat([dMain.update(main.subarray(16, -32)), dMain.final()]));

let off = 0, idx = 0, validator = null;
const errors = [];
while (off < plain.length) {
  const l = readVarint(plain, off); off = l.o;
  const rec = plain.subarray(off, off + l.v);
  off += l.v;
  if (idx === 0) {
    validator = native.OnlineBackupValidator_New(rec, 1);
  } else {
    try { native.OnlineBackupValidator_AddFrame(validator, rec); }
    catch (e) { if (errors.length < 10) errors.push({ frame: idx, error: String(e.message || e) }); }
  }
  idx++;
}
try { native.OnlineBackupValidator_Finalize(validator); }
catch (e) { errors.push({ frame: 'finalize', error: String(e.message || e) }); }

console.log(JSON.stringify({ snapshot: snapDir, records: idx, frames: idx - 1, errors: errors.length, firstErrors: errors }, null, 2));
