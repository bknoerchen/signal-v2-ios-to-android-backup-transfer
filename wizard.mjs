import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const rl = createInterface({ input, output });

function normalizeKey(text) {
  return text
    .trim()
    .replace(/#/g, 'o')
    .replace(/=/g, '0')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
}

function findIosMainJsonl(dir) {
  if (existsSync(join(dir, 'main.jsonl'))) return join(dir, 'main.jsonl');
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir).filter(e => !e.startsWith('.'));
  if (entries.length === 1 && existsSync(join(dir, entries[0], 'main.jsonl'))) {
    return join(dir, entries[0], 'main.jsonl');
  }
  return null;
}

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

try {
  console.log('\n=== Signal iOS (JSONL) -> Android Backup V2 Wizard ===\n');

  // Step 1: Prepare directories
  const iosDir = './work/01-ios-export';
  const androidSyncDir = './work/02-android-sync-backup/SignalBackups';
  const keyFile = './work/key.txt';
  mkdirSync(iosDir, { recursive: true });
  mkdirSync(androidSyncDir, { recursive: true });
  console.log('✓ Created working directories under ./work/\n');

  // Step 2: Recovery Key
  let hasValidKey = false;
  if (existsSync(keyFile)) {
    const norm = normalizeKey(readFileSync(keyFile, 'utf8'));
    if (norm.length === 64) {
      console.log(`✓ Found valid 64-character recovery key in ${keyFile}\n`);
      hasValidKey = true;
    } else {
      console.log(`! Existing ${keyFile} has ${norm.length} characters after normalization (expected 64).`);
    }
  }

  while (!hasValidKey) {
    console.log('Step 1: Recovery Key');
    console.log('  On Android: Signal -> Settings -> Backups -> On-device backups -> Turn On.');
    console.log('  Copy the 64-character recovery key.');
    const entered = await rl.question('Paste your 64-character recovery key here: ');
    const norm = normalizeKey(entered);
    if (norm.length === 64) {
      writeFileSync(keyFile, entered.trim() + '\n');
      console.log(`✓ Saved normalized-valid key to ${keyFile}\n`);
      hasValidKey = true;
    } else {
      console.log(`✗ Got ${norm.length} alphanumeric characters after normalization (expected 64). Please try again.\n`);
    }
  }

  // Step 3: iOS Export
  while (!findIosMainJsonl(iosDir)) {
    console.log('Step 2: iPhone Chat Export');
    console.log('  1. On iPhone: Signal -> Settings -> Chats -> Export Chat History -> Save to Files.');
    console.log(`  2. Copy the exported contents (main.jsonl + files/) into: ${iosDir}`);
    await rl.question('Press Enter when the iOS export is in place...');
    if (!findIosMainJsonl(iosDir)) {
      console.log(`✗ Could not find main.jsonl in ${iosDir} (or a single subfolder). Please check and try again.\n`);
    }
  }
  console.log(`✓ Found iOS export in ${iosDir}\n`);

  // Step 4: Android Sync Backup
  while (!findSnapshot('./work/02-android-sync-backup')) {
    console.log('Step 3: Android Sync Backup (for active group keys)');
    console.log('  1. On Android: Register Signal, wait 1-2 min on Wi-Fi for groups to sync.');
    console.log('  2. Settings -> Backups -> On-device backups -> Create backup.');
    console.log(`  3. Copy Internal Storage/Documents/SignalBackups/ into: ./work/02-android-sync-backup/`);
    await rl.question('Press Enter when the Android sync backup is in place...');
    if (!findSnapshot('./work/02-android-sync-backup')) {
      console.log('✗ Could not find a signal-backup-* folder in ./work/02-android-sync-backup/. Please try again.\n');
    }
  }
  console.log('✓ Found Android sync backup\n');

  // Step 5: Convert & Merge
  console.log('Step 4: Converting iOS JSONL to Backup V2...');
  execFileSync('node', ['jsonl-to-v2.mjs'], { stdio: 'inherit' });

  console.log('\nMerging Android account & real group keys...');
  execFileSync('node', ['merge-android-keys.mjs'], { stdio: 'inherit' });

  if (existsSync('./node_modules/@signalapp/libsignal-client')) {
    console.log('\nValidating final backup with @signalapp/libsignal-client...');
    execFileSync('node', ['validate-backup.mjs'], { stdio: 'inherit' });
  }

  // Step 6: Restore instructions
  console.log('\n=== Done! Next steps on your Android phone ===');
  console.log('1. Clear Signal app data (Settings -> Apps -> Signal -> Storage -> Clear all data). Do NOT open Signal yet.');
  console.log('2. Delete Internal Storage/Documents/SignalBackups/ on the phone.');
  console.log('3. Copy ./work/04-final-backup/SignalBackups/ to Internal Storage/Documents/SignalBackups/ and wait 100% until transfer finishes.');
  console.log('4. Open Signal -> Transfer or restore account -> Restore from backup -> On-device backup -> select Documents -> enter your 64-character key.\n');
} finally {
  rl.close();
}
