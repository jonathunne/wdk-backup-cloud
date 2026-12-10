/**
 * @implements {CloudProvider}
 */
export class CloudKitProvider implements CloudProvider {
    /** @private */
    private static _validateDatabase;
    /** @private */
    private static _createWebServicesDatabase;
    /**
     * @param {CloudKitConfig} config - Provider configuration.
     * @throws {CloudValidationError} if `maxSyncRetries`, `syncRetryDelayMs`, or `timeout` are out of range,
     *   if `database` does not implement {@link CloudKitDatabase}, or if `database` is not set and
     *   `containerIdentifier`, `environment` or `getCloudKitAuth` is missing or invalid.
     */
    constructor(config: CloudKitConfig);
    /** @private */
    private _zoneName;
    /** @private */
    private _recordName;
    /** @private */
    private _recordType;
    /** @private */
    private _cloudEmail;
    /** @private */
    private _maxSyncRetries;
    /** @private */
    private _syncRetryDelayMs;
    /**
     * @private
     * @type {CloudKitDatabase}
     */
    private _database;
    /**
     * Store the encrypted master key in the CloudKit private database,
     * overwriting any existing record, then verify the write succeeded.
     *
     * @param {string} encryptedKey - The encrypted wallet master key.
     * @returns {Promise<CloudEncryptionKeyFile>} The stored backup payload.
     * @throws {CloudAuthError} if the CloudKit user is not signed in.
     * @throws {CloudUnavailableError} if CloudKit is unreachable.
     * @throws {CloudStorageError} if the write fails, the quota is exceeded, or it cannot be verified.
     */
    upload(encryptedKey: string): Promise<CloudEncryptionKeyFile>;
    /**
     * Retrieve the stored backup record from CloudKit, retrying transient
     * failures up to `maxSyncRetries` times.
     *
     * @returns {Promise<CloudEncryptionKeyFile | null>} The backup payload, or `null` if none exists.
     * @throws {CloudAuthError} if the CloudKit user is not signed in.
     * @throws {CloudUnavailableError} if CloudKit is unreachable.
     * @throws {CloudStorageError} if the read fails or the record is malformed.
     */
    download(): Promise<CloudEncryptionKeyFile | null>;
    /**
     * Permanently delete the backup record from CloudKit. Idempotent — a
     * missing record is treated as success.
     *
     * @returns {Promise<void>}
     * @throws {CloudAuthError} if the CloudKit user is not signed in.
     * @throws {CloudUnavailableError} if CloudKit is unreachable.
     * @throws {CloudStorageError} if the record lacks a `recordChangeTag` or the delete fails.
     */
    delete(): Promise<void>;
    /**
     * Lightweight probe that checks whether CloudKit is reachable and the
     * user is authenticated.
     *
     * @returns {Promise<boolean>} `true` if available, `false` otherwise (never throws).
     */
    isAvailable(): Promise<boolean>;
    /**
     * Check whether a backup record exists without returning its content.
     *
     * @returns {Promise<boolean>} `true` if a backup exists, `false` otherwise (never throws).
     */
    exists(): Promise<boolean>;
    /** @private */
    private _probeCloudKit;
    /** @private */
    private _lookupRecord;
    /** @private */
    private _recordExists;
    /** @private */
    private _saveRecord;
    /** @private */
    private _deleteRecord;
    /** @private */
    private _recordToPayload;
    /** @private */
    private _assertAvailable;
    /** @private */
    private _isAuthError;
    /** @private */
    private _mapError;
}
export type CloudEncryptionKeyFile = import("../cloudBackup.js").CloudEncryptionKeyFile;
export type CloudProvider = import("../cloudBackup.js").CloudProvider;
/**
 * CloudKit Web Services credentials supplied by the caller.
 *
 * Only used by the default Web Services transport. Note that CloudKit may
 * refuse private database access to web auth tokens obtained natively
 * (`CKFetchWebAuthTokenOperation`); in that case pass a {@link CloudKitDatabase}.
 */
export type CloudKitAuthContext = {
    /**
     * - API token from the CloudKit Dashboard (web services).
     */
    apiToken: string;
    /**
     * - User web auth token for private database access.
     */
    webAuthToken: string;
};
/**
 * A CloudKit record field value.
 */
export type CloudKitFieldValue = {
    /**
     * - The field value.
     */
    value?: string | number;
};
/**
 * A CloudKit record, in the shape used by CloudKit Web Services.
 */
export type CloudKitRecord = {
    /**
     * - The record name.
     */
    recordName: string;
    /**
     * - The record type.
     */
    recordType: string;
    /**
     * - The server change tag, when the record was read from CloudKit.
     */
    recordChangeTag?: string;
    /**
     * - The record fields.
     */
    fields: Record<string, CloudKitFieldValue>;
};
/**
 * Access to the CloudKit private database, used by {@link CloudKitProvider}
 * in place of its default Web Services transport.
 *
 * Implementations only move records; the provider handles the payload,
 * read-back verification, retries and error mapping. To report a failure,
 * throw one of the package's errors:
 *  - {@link CloudAuthError} if the user is not signed in or access is denied;
 *  - {@link CloudUnavailableError} if CloudKit cannot be reached (offline,
 *    timeout, rate limited, service unavailable) — reads are retried;
 *  - {@link CloudStorageError} for any other failure, including an exceeded quota.
 * Any other thrown value is treated as a {@link CloudStorageError}.
 */
export type CloudKitDatabase = {
    /**
     * - Reads a record from the server, resolving `null` if it does not exist.
     */
    lookupRecord: (recordName: string, zoneName: string, desiredKeys: string[]) => Promise<CloudKitRecord | null>;
    /**
     * - Saves the record on the server, overwriting any existing record with the same name.
     */
    saveRecord: (record: CloudKitRecord, zoneName: string) => Promise<void>;
    /**
     * - Deletes the record from the server; must succeed if it no longer exists.
     */
    deleteRecord: (record: CloudKitRecord, zoneName: string) => Promise<void>;
};
/**
 * Config for {@link CloudKitProvider}.
 *
 * Set either `database`, or `containerIdentifier`, `environment` and
 * `getCloudKitAuth` for the default Web Services transport.
 */
export type CloudKitConfig = {
    /**
     * - Caller-supplied access to the CloudKit private database. When set, the Web Services options are ignored.
     */
    database?: CloudKitDatabase;
    /**
     * - CloudKit container identifier, e.g. `iCloud.com.example.app`. Required without `database`.
     */
    containerIdentifier?: string;
    /**
     * - CloudKit environment. Required without `database`.
     */
    environment?: "development" | "production";
    /**
     * - Returns fresh CloudKit web auth credentials before each API call. Required without `database`.
     */
    getCloudKitAuth?: () => Promise<CloudKitAuthContext>;
    /**
     * - Custom zone name. Default: `_defaultZone`.
     */
    zoneName?: string;
    /**
     * - Stable record name for the backup. Default: `wallet_backup_key`.
     */
    recordName?: string;
    /**
     * - CloudKit record type. Default: `WalletBackup`.
     */
    recordType?: string;
    /**
     * - The user's cloud email — stored inside the backup record for traceability.
     */
    cloudEmail?: string;
    /**
     * - Max number of record fetch retries during download. Default: `10`.
     */
    maxSyncRetries?: number;
    /**
     * - Delay in ms between fetch retries during download. Default: `1000`.
     */
    syncRetryDelayMs?: number;
    /**
     * - Network timeout in milliseconds for the Web Services transport. Default: `30000`.
     */
    timeout?: number;
};
