// Copyright 2026 Tether Operations Limited
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * CloudKitProvider — stores the encrypted master key in the user's CloudKit
 * private database.
 *
 * Design constraints:
 *  - Uses CloudKit private database records (not legacy iCloud Drive files).
 *  - Pure JavaScript. By default it talks to CloudKit Web Services with
 *    `fetch()`, authenticated by the caller via `getCloudKitAuth`. Callers that
 *    reach CloudKit another way (e.g. a platform's native CloudKit API) pass a
 *    {@link CloudKitDatabase} instead; the provider keeps the backup logic.
 *  - Payload mirrors `CloudEncryptionKeyFile`.
 *  - Never logs the encrypted key material or auth tokens.
 */

import {
  CloudAuthError,
  CloudStorageError,
  CloudUnavailableError,
  CloudValidationError
} from '../errors.js'
import { CloudHttpError } from '../http-error.js'
import { CloudKitWebServicesDatabase } from './cloudKitWebServicesDatabase.js'

/**
 * @typedef {import('../cloudBackup.js').CloudEncryptionKeyFile} CloudEncryptionKeyFile
 * @typedef {import('../cloudBackup.js').CloudProvider} CloudProvider
 */

/**
 * CloudKit Web Services credentials supplied by the caller.
 *
 * Only used by the default Web Services transport. Note that CloudKit may
 * refuse private database access to web auth tokens obtained natively
 * (`CKFetchWebAuthTokenOperation`); in that case pass a {@link CloudKitDatabase}.
 *
 * @typedef {Object} CloudKitAuthContext
 * @property {string} apiToken - API token from the CloudKit Dashboard (web services).
 * @property {string} webAuthToken - User web auth token for private database access.
 */

/**
 * A CloudKit record field value.
 *
 * @typedef {Object} CloudKitFieldValue
 * @property {string | number} [value] - The field value.
 */

/**
 * A CloudKit record, in the shape used by CloudKit Web Services.
 *
 * @typedef {Object} CloudKitRecord
 * @property {string} recordName - The record name.
 * @property {string} recordType - The record type.
 * @property {string} [recordChangeTag] - The server change tag, when the record was read from CloudKit.
 * @property {Record<string, CloudKitFieldValue>} fields - The record fields.
 */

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
 *
 * @typedef {Object} CloudKitDatabase
 * @property {(recordName: string, zoneName: string, desiredKeys: string[]) => Promise<CloudKitRecord | null>} lookupRecord - Reads a record from the server, resolving `null` if it does not exist.
 * @property {(record: CloudKitRecord, zoneName: string) => Promise<void>} saveRecord - Saves the record on the server, overwriting any existing record with the same name.
 * @property {(record: CloudKitRecord, zoneName: string) => Promise<void>} deleteRecord - Deletes the record from the server; must succeed if it no longer exists.
 */

/**
 * Config for {@link CloudKitProvider}.
 *
 * Set either `database`, or `containerIdentifier`, `environment` and
 * `getCloudKitAuth` for the default Web Services transport.
 *
 * @typedef {Object} CloudKitConfig
 * @property {CloudKitDatabase} [database] - Caller-supplied access to the CloudKit private database. When set, the Web Services options are ignored.
 * @property {string} [containerIdentifier] - CloudKit container identifier, e.g. `iCloud.com.example.app`. Required without `database`.
 * @property {'development' | 'production'} [environment] - CloudKit environment. Required without `database`.
 * @property {() => Promise<CloudKitAuthContext>} [getCloudKitAuth] - Returns fresh CloudKit web auth credentials before each API call. Required without `database`.
 * @property {string} [zoneName] - Custom zone name. Default: `_defaultZone`.
 * @property {string} [recordName] - Stable record name for the backup. Default: `wallet_backup_key`.
 * @property {string} [recordType] - CloudKit record type. Default: `WalletBackup`.
 * @property {string} [cloudEmail] - The user's cloud email — stored inside the backup record for traceability.
 * @property {number} [maxSyncRetries] - Max number of record fetch retries during download. Default: `10`.
 * @property {number} [syncRetryDelayMs] - Delay in ms between fetch retries during download. Default: `1000`.
 * @property {number} [timeout] - Network timeout in milliseconds for the Web Services transport. Default: `30000`.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_ZONE_NAME = '_defaultZone'
const DEFAULT_RECORD_NAME = 'wallet_backup_key'
const DEFAULT_RECORD_TYPE = 'WalletBackup'
const DEFAULT_MAX_SYNC_RETRIES = 10
const DEFAULT_SYNC_RETRY_DELAY_MS = 1000
const DEFAULT_TIMEOUT_MS = 30000
const ENVIRONMENTS = ['development', 'production']

const BACKUP_FIELD_KEYS = ['encryptionKey', 'savedAt', 'cloudEmail']

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * @implements {CloudProvider}
 */
export class CloudKitProvider {
  /**
   * @param {CloudKitConfig} config - Provider configuration.
   * @throws {CloudValidationError} if `maxSyncRetries`, `syncRetryDelayMs`, or `timeout` are out of range,
   *   if `database` does not implement {@link CloudKitDatabase}, or if `database` is not set and
   *   `containerIdentifier`, `environment` or `getCloudKitAuth` is missing or invalid.
   */
  constructor (config) {
    /** @private */
    this._zoneName = config.zoneName ?? DEFAULT_ZONE_NAME
    /** @private */
    this._recordName = config.recordName ?? DEFAULT_RECORD_NAME
    /** @private */
    this._recordType = config.recordType ?? DEFAULT_RECORD_TYPE
    /** @private */
    this._cloudEmail = config.cloudEmail ?? ''
    /** @private */
    this._maxSyncRetries = config.maxSyncRetries ?? DEFAULT_MAX_SYNC_RETRIES
    /** @private */
    this._syncRetryDelayMs = config.syncRetryDelayMs ?? DEFAULT_SYNC_RETRY_DELAY_MS

    const timeout = config.timeout ?? DEFAULT_TIMEOUT_MS

    if (!Number.isInteger(this._maxSyncRetries) || this._maxSyncRetries < 1) {
      throw new CloudValidationError(
        'CloudKitConfig.maxSyncRetries must be an integer >= 1'
      )
    }

    if (!Number.isFinite(this._syncRetryDelayMs) || this._syncRetryDelayMs < 0) {
      throw new CloudValidationError(
        'CloudKitConfig.syncRetryDelayMs must be a number >= 0'
      )
    }

    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new CloudValidationError(
        'CloudKitConfig.timeout must be a number greater than 0'
      )
    }

    /**
     * @private
     * @type {CloudKitDatabase}
     */
    this._database = config.database !== undefined
      ? CloudKitProvider._validateDatabase(config.database)
      : CloudKitProvider._createWebServicesDatabase(config, timeout)
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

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
  async upload (encryptedKey) {
    await this._assertAvailable()

    /** @type {CloudEncryptionKeyFile} */
    const payload = {
      encryptionKey: encryptedKey,
      savedAt: new Date().toISOString(),
      cloudEmail: this._cloudEmail
    }

    try {
      await this._saveRecord(payload)
    } catch (cause) {
      throw this._mapError(cause, 'Failed to write backup to CloudKit')
    }

    try {
      const record = await this._lookupRecord()
      if (!record) {
        throw new CloudStorageError(
          'CloudKit backup failed: record not found after write'
        )
      }
      if (this._recordToPayload(record).encryptionKey !== payload.encryptionKey) {
        throw new CloudStorageError(
          'CloudKit backup failed: stored key does not match after write'
        )
      }
      return payload
    } catch (cause) {
      if (cause instanceof CloudStorageError) throw cause
      throw this._mapError(cause, 'Failed to verify CloudKit backup')
    }
  }

  /**
   * Retrieve the stored backup record from CloudKit, retrying transient
   * failures up to `maxSyncRetries` times.
   *
   * @returns {Promise<CloudEncryptionKeyFile | null>} The backup payload, or `null` if none exists.
   * @throws {CloudAuthError} if the CloudKit user is not signed in.
   * @throws {CloudUnavailableError} if CloudKit is unreachable.
   * @throws {CloudStorageError} if the read fails or the record is malformed.
   */
  async download () {
    await this._assertAvailable()

    let exists
    try {
      exists = await this._recordExists()
    } catch (cause) {
      throw this._mapError(cause, 'Failed to read backup from CloudKit')
    }
    if (!exists) return null

    /** @type {unknown} */
    let lastError
    for (let attempt = 1; attempt <= this._maxSyncRetries; attempt++) {
      try {
        const record = await this._lookupRecord()
        if (!record) return null
        return this._recordToPayload(record)
      } catch (cause) {
        lastError = cause
        if (cause instanceof CloudStorageError) throw cause
        if (this._isAuthError(cause)) {
          throw this._mapError(cause, 'Failed to read backup from CloudKit')
        }
        if (attempt < this._maxSyncRetries) {
          await new Promise((resolve) => setTimeout(resolve, this._syncRetryDelayMs))
        }
      }
    }

    throw this._mapError(
      lastError,
      `Failed to read backup from CloudKit after ${this._maxSyncRetries} attempts`
    )
  }

  /**
   * Permanently delete the backup record from CloudKit. Idempotent — a
   * missing record is treated as success.
   *
   * @returns {Promise<void>}
   * @throws {CloudAuthError} if the CloudKit user is not signed in.
   * @throws {CloudUnavailableError} if CloudKit is unreachable.
   * @throws {CloudStorageError} if the record lacks a `recordChangeTag` or the delete fails.
   */
  async delete () {
    await this._assertAvailable()

    try {
      const record = await this._lookupRecord()
      if (!record) return

      await this._deleteRecord(record)
    } catch (cause) {
      throw this._mapError(cause, 'Failed to delete backup from CloudKit')
    }
  }

  /**
   * Lightweight probe that checks whether CloudKit is reachable and the
   * user is authenticated.
   *
   * @returns {Promise<boolean>} `true` if available, `false` otherwise (never throws).
   */
  async isAvailable () {
    try {
      await this._probeCloudKit()
      return true
    } catch {
      return false
    }
  }

  /**
   * Check whether a backup record exists without returning its content.
   *
   * @returns {Promise<boolean>} `true` if a backup exists, `false` otherwise (never throws).
   */
  async exists () {
    try {
      const available = await this.isAvailable()
      if (!available) return false
      return await this._recordExists()
    } catch {
      return false
    }
  }

  // -------------------------------------------------------------------------
  // CloudKit record helpers
  // -------------------------------------------------------------------------

  /** @private */
  async _probeCloudKit () {
    await this._lookupRecord()
  }

  /** @private */
  async _lookupRecord () {
    return await this._database.lookupRecord(
      this._recordName,
      this._zoneName,
      [...BACKUP_FIELD_KEYS]
    )
  }

  /** @private */
  async _recordExists () {
    const record = await this._lookupRecord()
    return record !== null
  }

  /** @private */
  async _saveRecord (payload) {
    await this._database.saveRecord(
      {
        recordType: this._recordType,
        recordName: this._recordName,
        fields: {
          encryptionKey: { value: payload.encryptionKey },
          savedAt: { value: payload.savedAt },
          cloudEmail: { value: payload.cloudEmail }
        }
      },
      this._zoneName
    )
  }

  /** @private */
  async _deleteRecord (record) {
    await this._database.deleteRecord(
      { ...record, recordType: this._recordType, recordName: this._recordName },
      this._zoneName
    )
  }

  /** @private */
  _recordToPayload (record) {
    const fields = record.fields ?? {}
    const encryptionKey = fields.encryptionKey?.value
    const savedAt = fields.savedAt?.value
    const cloudEmail = fields.cloudEmail?.value

    if (
      typeof encryptionKey !== 'string' ||
      typeof savedAt !== 'string' ||
      typeof cloudEmail !== 'string'
    ) {
      throw new CloudStorageError(
        'CloudKit backup payload has an unexpected shape'
      )
    }

    return {
      encryptionKey,
      savedAt,
      cloudEmail
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /** @private */
  static _validateDatabase (database) {
    const methods = ['lookupRecord', 'saveRecord', 'deleteRecord']
    if (!database || methods.some((name) => typeof database[name] !== 'function')) {
      throw new CloudValidationError(
        'CloudKitConfig.database must implement lookupRecord, saveRecord and deleteRecord'
      )
    }
    return database
  }

  /** @private */
  static _createWebServicesDatabase (config, timeout) {
    if (typeof config.containerIdentifier !== 'string' || config.containerIdentifier === '') {
      throw new CloudValidationError(
        'CloudKitConfig.containerIdentifier is required when CloudKitConfig.database is not set'
      )
    }

    if (!ENVIRONMENTS.includes(config.environment)) {
      throw new CloudValidationError(
        "CloudKitConfig.environment must be 'development' or 'production' when CloudKitConfig.database is not set"
      )
    }

    if (typeof config.getCloudKitAuth !== 'function') {
      throw new CloudValidationError(
        'CloudKitConfig.getCloudKitAuth is required when CloudKitConfig.database is not set'
      )
    }

    return new CloudKitWebServicesDatabase({
      containerIdentifier: config.containerIdentifier,
      environment: config.environment,
      getCloudKitAuth: config.getCloudKitAuth,
      timeout
    })
  }

  /** @private */
  async _assertAvailable () {
    try {
      await this._probeCloudKit()
    } catch (cause) {
      if (this._isAuthError(cause)) {
        throw new CloudAuthError(
          'CloudKit user not signed in — authentication failed',
          cause
        )
      }
      throw new CloudUnavailableError(
        'CloudKit is not available. Ensure the user is signed in and CloudKit is enabled.',
        cause
      )
    }
  }

  /** @private */
  _isAuthError (cause) {
    if (cause instanceof CloudHttpError) {
      return cause.status === 401 || cause.status === 403
    }
    return cause instanceof CloudAuthError
  }

  /** @private */
  _mapError (cause, context) {
    if (cause instanceof CloudHttpError) {
      const status = cause.status
      const reason = cause.message.toUpperCase()

      if (status === 401 || status === 403) {
        return new CloudAuthError(
          `CloudKit user not signed in — ${context}`,
          cause
        )
      }

      if (
        reason.includes('QUOTA') ||
        cause.detail.toLowerCase().includes('quota') ||
        cause.detail.toLowerCase().includes('insufficient storage')
      ) {
        return new CloudStorageError(
          `CloudKit storage quota exceeded — ${context}`,
          cause
        )
      }

      if (
        status === null ||
        status === 429 ||
        status === 502 ||
        status === 503 ||
        status === 504
      ) {
        return new CloudUnavailableError(
          `CloudKit service unavailable — ${context}`,
          cause
        )
      }

      return new CloudStorageError(`${context}: ${cause.message}`, cause)
    }

    // Errors thrown by a caller-supplied CloudKitDatabase.
    if (cause instanceof CloudAuthError) {
      return new CloudAuthError(`CloudKit user not signed in — ${context}`, cause)
    }

    if (cause instanceof CloudUnavailableError) {
      return new CloudUnavailableError(`CloudKit service unavailable — ${context}`, cause)
    }

    if (cause instanceof CloudStorageError) {
      return new CloudStorageError(`${context}: ${cause.message}`, cause)
    }

    const msg =
      cause instanceof Error ? cause.message.toLowerCase() : String(cause)

    return new CloudStorageError(`${context}: ${msg}`, cause)
  }
}
