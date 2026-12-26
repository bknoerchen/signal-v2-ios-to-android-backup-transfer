# Signal iOS Chat Export (JSONL) to Android Backup V2 Transfer

> **Status:** Completed & archived (verified with Signal iOS/Android in Dec 2026).
>
> **Based on:** `signal-backup-v2-helper` by **Marc Schwaiger** (Node.js Signal Backup V2 helper & validator) — see [`LICENSE`](LICENSE).
>
> **Note for Coding Agents / Maintainers:** Scroll down to [Developer & Agent Specification](#developer--agent-specification) for the verified cryptographic specification and reference scripts.

---

## Beginner Guide: How to Transfer Your Signal Chats from iPhone to Android

> **Tip:** You can run the interactive setup wizard (`npm install && npm run wizard`) to be guided step-by-step through the whole process, or follow the manual steps below.

### What You Need
- **Old iPhone** with Signal installed
- **New Android phone** with Signal installed
- A **Linux / macOS / Windows (WSL) computer** with **Node.js v22+** installed
- A way to transfer files between your computer and phones (USB cables, cloud storage, or wireless transfer)

### Directory Layout (all user data stays inside `work/`)
```text
work/
├── key.txt                  # Your 64-character Signal recovery key
├── 01-ios-export/           # Unencrypted export folder from iPhone (main.jsonl + files/)
├── 02-android-sync-backup/  # Temporary backup from Android after server group sync
├── 03-converted-backup/     # Converted iOS archive (messages + encrypted media)
└── 04-final-backup/         # Final merged archive ready to copy to Android
```

---

### Step 1: Set Up the Working Directory
Open a terminal in your project directory (containing `jsonl-to-v2.mjs`, `merge-android-keys.mjs`, and `backup.proto`) and run:
```bash
npm install
mkdir -p work/01-ios-export work/02-android-sync-backup/SignalBackups
```
*(Note: `backup.proto` is included directly in the project directory. Upstream definition: `signalapp/libsignal` -> `rust/message-backup/src/proto/backup.proto`.)*

### Step 2: Export Your Chat History on the iPhone & Copy to PC
1. Open **Signal** on your iPhone.
2. Go to **Settings > Chats > Export Chat History** and wait until Signal finishes packaging the export.
3. In the iOS Share Sheet, tap **Save to Files** and save the folder under **On My iPhone** (for example inside **Downloads** or **Chrome/Firefox** app folders, which are visible over USB).
4. Transfer the exported folder to your computer and place its contents (`main.jsonl`, `metadata.json`, and `files/`) inside `work/01-ios-export/`:
   - **Linux:** Connect the iPhone via USB, unlock the iPhone, and tap **Trust** when prompted. Open your iPhone in your file manager, navigate to the saved folder, and copy its contents into `work/01-ios-export/`.
   - **macOS:** Send the folder directly via **AirDrop** from the iOS Share Sheet (or copy it via **Finder > [Your iPhone] > Files**).
   - **Windows:** Connect via USB, open the **Apple Devices** app (or **iTunes**), go to **Files**, and save the folder to your PC.

### Step 3: Register on Android & Sync Active Groups
1. Install **Signal** on your new Android phone, open it, and register with your phone number & Signal PIN.
2. Wait 1–2 minutes on Wi-Fi so Signal automatically restores your active groups from the server (Storage Service).
3. Go to **Settings > Backups > On-device backups**, turn it **On**, select `Documents` as the backup folder (Signal will create `Documents/SignalBackups/`), and save the displayed **64-character recovery key** into `work/key.txt` (paste it exactly as shown by Signal—spaces, uppercase letters, `#`, and `=` are normalized automatically).
4. Tap **Create backup** once and copy `Internal Storage/Documents/SignalBackups/` (via USB or wireless/cloud transfer) to `work/02-android-sync-backup/SignalBackups/`.

### Step 4: Convert JSONL & Merge Android Account + Real Group Keys
1. Convert the iPhone JSONL export into an encrypted Backup V2 archive (encrypts all local media files with a 64-byte `localKey` and marks them `wasDownloaded = true`):
   ```bash
   node jsonl-to-v2.mjs
   ```
2. Inject your Android account identity and transplant the real 32-byte group `masterKey`s from your synced Android backup (so active groups merge seamlessly with old chat histories without duplicate groups):
   ```bash
   node merge-android-keys.mjs
   ```
   *(Both scripts default to the `./work/` layout above, but also accept custom paths as positional CLI arguments: `node jsonl-to-v2.mjs <exportDir> <outBaseDir> <keyFile>` and `node merge-android-keys.mjs <convertedSnapDir> <syncedAndroidSnapDir> <keyFile> <outSignalBackupsDir>`.)*

3. *(Optional)* **Validate against Signal's official Rust validator** (verifies every frame against `libsignal` before copying to the phone):
   ```bash
   npm install --no-save @signalapp/libsignal-client
   node validate-backup.mjs
   ```
   *(Expected output: `"errors": 0`. Alternatively, `backup-v2-raw.mjs` is also included for `official-validate`.)*

### Step 5: Restore on Your Android Phone
1. On your Android phone, clear Signal app data (**Settings > Apps > Signal > Storage > Clear all data**). Do **not** open Signal yet.
2. On your Android phone, delete `Internal Storage/Documents/SignalBackups/` and copy `./work/04-final-backup/SignalBackups/` to `Internal Storage/Documents/SignalBackups/` (via USB or wireless/cloud transfer).
   - **Important:** Wait until the file transfer finishes 100% (and safely eject/unmount if using USB)!
3. Open **Signal** on your Android phone:
   - Tap **Transfer or restore account > Restore from backup > On-device backup**.
   - Select the parent folder (`Documents`) and tap **Use this folder**.
   - Enter your **64-character recovery key** and verify your phone number.
   - Wait for the import progress bar to finish — all your chats, active groups, and media are now restored!

---

## How It Was Achieved

1. **Starting Point:** Signal iOS exports chats only as unencrypted JSONL (`main.jsonl` + `files/`), whereas Signal Android exclusively accepts the encrypted Backup V2 format.
2. **Key Derivation:** The 64-character Signal recovery key is normalized (`#` → `o`, `=` → `0`, lowercase) and derived into `backupKey` and `metadataKey` via HKDF-SHA256.
3. **Protobuf Reconstruction:** Each JSONL line is parsed against `backup.proto`, 64-bit integers (`Long`) and enums are converted, and missing 32-byte keys are populated.
4. **Cryptographic Validation:** Building on the validation approach from `backup-v2-raw.mjs` (`signal-backup-v2-helper`), the generated archive is verified directly against Signal's native Rust library (`@signalapp/libsignal-client`, `OnlineBackupValidator`) for 0 errors.
5. **Android Sync for Group Keys:** Because the iOS export lacks group `masterKey`s, Android is briefly registered normally so Signal fetches active groups from the server (Storage Service).
6. **Group Transplantation:** From a temporary local backup on the Android device, the real 32-byte `masterKey`s are extracted by group title and transplanted into the converted iOS archive.
7. **Seamless History Merge:** As a result, Signal Android immediately recognizes the imported groups as your own active groups—without "left group" status or duplicate chats.
8. **Media Format Analysis via Reference Photo:** A locally sent test photo from the Android backup served as the reference for the exact file format in the `files/` directory.
9. **64-Byte `localKey` Encryption:** Every media file receives a 64-byte `localKey`, is named via `SHA-256(plaintextHash || localKey)`, and is encrypted directly with `localKey[0..32]` (AES-256-CBC) + `localKey[32..64]` (HMAC-SHA256).
10. **Download Flag & Offline Restore:** Setting `wasDownloaded = true` on all media attachments and using the `SignalBackups/` directory layout lets Signal Android restore all messages, groups, and media completely offline.

---

## Developer & Agent Specification

### Technical Specification (Verified against Android Signal Backup V2)
1. **Passphrase Normalization (64-char Account Entropy Pool / Recovery Key):**
   `text.trim().replace(/#/g, "o").replace(/=/g, "0").replace(/[^a-zA-Z0-9]/g, "").toLowerCase()`
2. **HKDF-SHA256 Key Derivation (empty salt):**
   - `backupKey` (32B): `info = "20240801_SIGNAL_BACKUP_KEY"`
   - `metadataKey` (32B): `info = "20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY"`
   - `main` keys (64B): `info = "20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:" || backupId (16B)` -> `hmacKey = [0..32]`, `aesKey = [32..64]`
3. **Local Media File Encryption (`files/<2-hex>/<mediaName>`):**
   - `FilePointer.locatorInfo.key`: 64 random bytes (if `plaintextHash` or `transitCdnKey` is set).
   - `FilePointer.locatorInfo.localKey`: **64 random bytes** (whenever a matching file exists in `01-ios-export/files/`).
   - `mediaName`: `hex(sha256(plaintextHash || localKey))` (64 lowercase hex chars).
   - File layout: `iv (16B) || AES-256-CBC(localKey[0..32], iv, plainBytes) || HMAC-SHA256(localKey[32..64], iv || ciphertext)`.
   - `FilesFrame` index file (`files` inside snapshot dir): varint-delimited `FilesFrame { string mediaName = 1; }` entries.
4. **JSONL -> Protobuf Quirks (`backup.proto`):**
   - Convert 64-bit integer strings via `protobuf.util.Long.fromString()`, enum strings via `field.resolvedType.values[v] ?? 0`.
   - Populate omitted 32-byte keys (`mediaRootBackupKey`, `account.profileKey`, `recipient.group.masterKey`, `sticker.packKey`, `installedStickerPack.packKey`) with `randomBytes(32)`.
   - Set `MessageAttachment.wasDownloaded = true` whenever the file exists in `01-ios-export/files/` so Signal Android loads it from local `files/` instead of showing a failed download arrow.
   - Match group titles against a freshly synced Android backup to transplant real 32-byte `recipient.group.masterKey` + `snapshot` values, and clear `snapshot.avatarUrl = ""` on unmatched groups to prevent `AvatarGroupsV2DownloadJob` `NullPointerException` crashes after restore.
5. **Android Restore Layout:**
   - Parent directory on device must be named `SignalBackups/` containing `files/<2-hex>/<mediaName>` and `signal-backup-YYYY-MM-DD-HH-MM-SS/{main,metadata,files}`.
