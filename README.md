# @tetherto/wdk-backup-cloud

Cloud backup SDK for wallet apps built with WDK (Wallet Development Kit) by Tether. Stores an encrypted master key in **Google Drive** (`appDataFolder`) or **CloudKit** (private database) via a clean provider abstraction.

See the [Cloud Backup documentation](https://docs.wdk.tether.io/tools/backup-cloud/).

---

## Installation

```bash
npm install @tetherto/wdk-backup-cloud
```

---

## Requirements

| Platform | Cloud Target | Requirement |
| -------- | ------------ | ----------- |
| Any      | Google Drive | OAuth2 access token with `drive.appdata` scope |
| iOS      | CloudKit     | CloudKit container + web auth token from your app, or your own `CloudKitDatabase` |

**This SDK performs NO OAuth flows.** The caller supplies credentials.

### Runtime compatibility

Runs on:

- Node 18+
- React Native (Hermes)
- Bare

---

## Quick Start

### Google Drive

```js
import {
  CloudBackup,
  GoogleDriveProvider
} from '@tetherto/wdk-backup-cloud'

const provider = new GoogleDriveProvider({ accessToken: '<your_token>' })
const cloud = new CloudBackup(provider)

await cloud.uploadEncryptedKey(encryptedKey)
const backup = await cloud.downloadEncryptedKey() // CloudEncryptionKeyFile | null
```

### CloudKit

```js
import {
  CloudBackup,
  CloudKitProvider
} from '@tetherto/wdk-backup-cloud'

const provider = new CloudKitProvider({
  containerIdentifier: 'iCloud.com.example.wallet',
  environment: 'production',
  getCloudKitAuth: async () => ({
    apiToken: '<cloudkit_api_token>',
    webAuthToken: '<user_web_auth_token>'
  })
})

const cloud = new CloudBackup(provider)
await cloud.uploadEncryptedKey(encryptedKey)
```

### CloudKit with your own transport

By default `CloudKitProvider` reaches the private database over CloudKit Web Services. If your platform reaches CloudKit another way, for example through a native CloudKit API, pass a `database` instead. It only moves records; the provider still builds the payload, verifies every write by reading it back, retries reads and maps errors. The package itself stays pure JS.

On iOS this is the recommended setup, since Web Services tokens may not get private database access (see [CloudKit setup](#cloudkit-setup-integrators)).

`database` needs three functions:

| Function | Must |
| -------- | ---- |
| `lookupRecord(recordName, zoneName, desiredKeys)` | Resolve the record, or `null` if it does not exist |
| `saveRecord(record, zoneName)` | Overwrite any existing record with the same name |
| `deleteRecord(record, zoneName)` | Delete the record, and succeed if it no longer exists |

Records use the CloudKit Web Services shape: `{ recordName, recordType, recordChangeTag?, fields: { encryptionKey: { value }, savedAt: { value }, cloudEmail: { value } } }`. All three field values are strings. `recordChangeTag` is only used by the Web Services transport; your own transport can leave it out.

#### Example: native CloudKit on iOS

Native side (Swift), exposed to JS however your app bridges native code:

```swift
let db = CKContainer(identifier: "iCloud.com.example.app").privateCloudDatabase

func recordID(_ name: String, _ zone: String) -> CKRecord.ID {
  CKRecord.ID(recordName: name, zoneID: CKRecordZone.ID(zoneName: zone, ownerName: CKCurrentUserDefaultName))
}

// lookup: return the record's fields, or nil on .unknownItem
let record = try await db.record(for: recordID(name, zone))

// save: overwrite whatever is on the server
let rec = CKRecord(recordType: type, recordID: recordID(name, zone))
rec["encryptionKey"] = key; rec["savedAt"] = savedAt; rec["cloudEmail"] = email
_ = try await db.modifyRecords(saving: [rec], deleting: [], savePolicy: .allKeys)

// delete: treat .unknownItem as success
try await db.deleteRecord(withID: recordID(name, zone))
```

On failure, reject with the `CKError` code name, for example `notAuthenticated`, `networkUnavailable` or `quotaExceeded`.

JS side, where `CloudKitNative` is your bridge to the Swift functions:

```js
import {
  CloudAuthError,
  CloudBackup,
  CloudKitProvider,
  CloudStorageError,
  CloudUnavailableError
} from '@tetherto/wdk-backup-cloud'

const toCloudError = (e) => {
  if (['notAuthenticated', 'permissionFailure'].includes(e.code)) return new CloudAuthError(e.message)
  if (['networkUnavailable', 'networkFailure', 'serviceUnavailable', 'requestRateLimited', 'zoneBusy'].includes(e.code)) return new CloudUnavailableError(e.message)
  return new CloudStorageError(e.message) // quotaExceeded and everything else
}

const wrap = (fn) => async (...args) => {
  try {
    return await fn(...args)
  } catch (e) {
    throw toCloudError(e)
  }
}

const provider = new CloudKitProvider({
  database: {
    lookupRecord: wrap((recordName, zoneName) => CloudKitNative.lookup(recordName, zoneName)),
    saveRecord: wrap((record, zoneName) => CloudKitNative.save(record, zoneName)),
    deleteRecord: wrap((record, zoneName) => CloudKitNative.delete(record.recordName, zoneName))
  }
})

const cloud = new CloudBackup(provider)
```

Use the same container and environment in the native code as in the CloudKit Dashboard.

To report a failure, throw one of the package's errors:

| Throw | When | Effect |
| ----- | ---- | ------ |
| `CloudAuthError` | The user is not signed in, or access is denied | Surfaced as `CloudAuthError`; reads are not retried |
| `CloudUnavailableError` | CloudKit cannot be reached (offline, timeout, rate limited) | Reads are retried; then surfaced as `CloudUnavailableError` |
| `CloudStorageError` | Any other failure, including an exceeded quota | Surfaced as `CloudStorageError` |

Anything else thrown is surfaced as `CloudStorageError`.

---

## CloudKit setup (integrators)

1. Enable **CloudKit** on your app in Apple Developer.
2. Create a record type `WalletBackup` (or customize via `recordType` config) with fields:
   - `encryptionKey` (String)
   - `savedAt` (String)
   - `cloudEmail` (String)
3. Deploy schema to production.
4. Then either:
   - **Native transport (recommended on iOS):** implement the three `database` functions with native CloudKit. See [CloudKit with your own transport](#cloudkit-with-your-own-transport).
   - **Web Services transport:** enable **CloudKit web services**, obtain an API token, and wire `getCloudKitAuth()` to return fresh `apiToken` + `webAuthToken` from your app's CloudKit sign-in flow.

CloudKit may refuse private database access to web auth tokens obtained natively (`CKFetchWebAuthTokenOperation`), failing with `ACCESS_DENIED` ("private db access disabled for this account"). This has been seen on accounts with Advanced Data Protection on, or with "Access iCloud Data on the Web" off. The native transport is not affected.

---

## API Reference

### `GoogleDriveProvider`

`GoogleDriveConfig`:

| Field | Type | Notes |
| ----- | ---- | ----- |
| `accessToken` | `string` | Static OAuth2 token (optional) |
| `getAccessToken` | `() => Promise<string>` | Fresh token per request (optional) |
| `filePath` | `string` | Default: `wallet_backup_key.json` |
| `cloudEmail` | `string` | Stored inside the backup file |
| `timeout` | `number` | Default: `30000` |

- File stored in Google Drive `appDataFolder`
- Provide `accessToken` **or** `getAccessToken` (callback wins if both are set)

### `CloudKitProvider`

`CloudKitConfig`:

| Field | Type | Notes |
| ----- | ---- | ----- |
| `database` | `CloudKitDatabase` | Your own transport. When set, `containerIdentifier`, `environment`, `getCloudKitAuth` and `timeout` are not used |
| `containerIdentifier` | `string` | Required without `database` |
| `environment` | `'development' \| 'production'` | Required without `database` |
| `zoneName` | `string` | Default: `_defaultZone` |
| `recordName` | `string` | Default: `wallet_backup_key` |
| `recordType` | `string` | Default: `WalletBackup` |
| `cloudEmail` | `string` | Stored inside the backup record |
| `getCloudKitAuth` | `() => Promise<CloudKitAuthContext>` | Required without `database` |
| `maxSyncRetries` | `number` | Default: `10` |
| `syncRetryDelayMs` | `number` | Default: `1000` |
| `timeout` | `number` | Default: `30000` |

### `CloudBackup`

| Method | Description |
| ------ | ----------- |
| `uploadEncryptedKey(key)` | Validate + upload |
| `downloadEncryptedKey()` | Download or `null` |
| `deleteBackup()` | Idempotent delete |
| `isAvailable()` | Lightweight probe |
| `exists()` | Existence check without download |

---

## Stored payload

Both providers use the same `CloudEncryptionKeyFile` shape:

```json
{
  "encryptionKey": "<encrypted_wallet_master_key>",
  "savedAt": "2026-02-25T00:00:00.000Z",
  "cloudEmail": "user@example.com"
}
```

---

## Security

- Never logs encrypted keys or auth tokens
- No local persistence — in-request lifecycle only
- No OAuth flows in the SDK
- CloudKit uses the **private** database only
- Error messages must not include `Authorization` headers or token values

---

## Build

```bash
npm run lint
npm run build:types
npm test
npm run test:coverage
```

---

## License

Apache-2.0
