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
 * Default {@link CloudKitDatabase} for {@link CloudKitProvider}: talks to the
 * CloudKit private database over CloudKit Web Services with `fetch()`.
 *
 * Never logs record contents or auth tokens.
 *
 * @internal
 */

import { CloudStorageError } from '../errors.js'
import { CloudHttpError } from '../http-error.js'

/**
 * @typedef {import('./cloudKitProvider.js').CloudKitAuthContext} CloudKitAuthContext
 * @typedef {import('./cloudKitProvider.js').CloudKitDatabase} CloudKitDatabase
 * @typedef {import('./cloudKitProvider.js').CloudKitRecord} CloudKitRecord
 */

/**
 * @internal
 * @typedef {Object} CloudKitWebServicesConfig
 * @property {string} containerIdentifier - CloudKit container identifier.
 * @property {'development' | 'production'} environment - CloudKit environment.
 * @property {() => Promise<CloudKitAuthContext>} getCloudKitAuth - Returns fresh credentials before each request.
 * @property {number} timeout - Network timeout in milliseconds.
 */

const CLOUDKIT_API_BASE = 'https://api.apple-cloudkit.com/database/1'

/**
 * @internal
 * @implements {CloudKitDatabase}
 */
export class CloudKitWebServicesDatabase {
  /**
   * @param {CloudKitWebServicesConfig} config - Web Services configuration.
   */
  constructor (config) {
    /** @private */
    this._containerIdentifier = config.containerIdentifier
    /** @private */
    this._environment = config.environment
    /** @private */
    this._getCloudKitAuth = config.getCloudKitAuth
    /** @private */
    this._timeoutMs = config.timeout
    /** @private */
    this._fetchFn = globalThis.fetch.bind(globalThis)
  }

  /**
   * @param {string} recordName
   * @param {string} zoneName
   * @param {string[]} desiredKeys
   * @returns {Promise<CloudKitRecord | null>}
   */
  async lookupRecord (recordName, zoneName, desiredKeys) {
    const response = await this._request('records/lookup', {
      records: [{ recordName, desiredKeys: [...desiredKeys] }],
      zoneID: { zoneName }
    })

    if (response.status === 401 || response.status === 403) {
      throw new CloudHttpError('unauthorized', response.status)
    }

    if (!response.ok) {
      throw await this._httpError(response, 'CloudKit record lookup failed')
    }

    const body = await response.json()
    const record = body.records?.[0]
    if (!record || record.reason === 'RECORD_NOT_FOUND') {
      return null
    }
    if (record.reason) {
      throw new CloudHttpError(record.reason, null)
    }
    return record
  }

  /**
   * @param {CloudKitRecord} record
   * @param {string} zoneName
   * @returns {Promise<void>}
   */
  async saveRecord (record, zoneName) {
    const response = await this._request('records/modify', {
      operations: [
        {
          operationType: 'forceUpdate',
          record: {
            recordType: record.recordType,
            recordName: record.recordName,
            fields: record.fields
          }
        }
      ],
      zoneID: { zoneName }
    })

    if (response.status === 401 || response.status === 403) {
      throw new CloudHttpError('unauthorized', response.status)
    }

    if (!response.ok) {
      throw await this._httpError(response, 'CloudKit record save failed')
    }

    const body = await response.json()
    const result = body.records?.[0]
    if (result?.reason && result.reason !== 'RECORD_CHANGED') {
      throw new CloudHttpError(result.reason, null)
    }
  }

  /**
   * @param {CloudKitRecord} record
   * @param {string} zoneName
   * @returns {Promise<void>}
   */
  async deleteRecord (record, zoneName) {
    if (!record.recordChangeTag) {
      throw new CloudStorageError(
        'CloudKit record is missing recordChangeTag required for delete'
      )
    }

    const response = await this._request('records/modify', {
      operations: [
        {
          operationType: 'delete',
          record: {
            recordType: record.recordType,
            recordName: record.recordName,
            recordChangeTag: record.recordChangeTag
          }
        }
      ],
      zoneID: { zoneName }
    })

    if (response.status === 404) return

    if (response.status === 401 || response.status === 403) {
      throw new CloudHttpError('unauthorized', response.status)
    }

    if (!response.ok) {
      throw await this._httpError(response, 'CloudKit record delete failed')
    }

    // CloudKit reports per-operation failures as HTTP 200 with a `reason` on
    // the record, so inspect the body. A missing record is idempotent
    // success; any other reason is a real failure.
    const body = await response.json()
    const result = body.records?.[0]
    if (result?.reason && result.reason !== 'RECORD_NOT_FOUND') {
      throw new CloudHttpError(result.reason, null)
    }
  }

  /** @private */
  _databaseUrl (path, apiToken) {
    const base = `${CLOUDKIT_API_BASE}/${encodeURIComponent(this._containerIdentifier)}/${this._environment}/private/${path}`
    return `${base}?ckAPIToken=${encodeURIComponent(apiToken)}`
  }

  /** @private */
  async _request (path, body) {
    const auth = await this._getCloudKitAuth()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this._timeoutMs)

    try {
      return await this._fetchFn(this._databaseUrl(path, auth.apiToken), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Apple-CloudKit-Web-Auth-Token': auth.webAuthToken
        },
        body: JSON.stringify(body),
        signal: controller.signal
      })
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'AbortError') {
        throw new CloudHttpError('network timeout', null)
      }
      if (cause instanceof CloudHttpError) throw cause
      throw new CloudHttpError(
        cause instanceof Error ? cause.message : String(cause),
        null
      )
    } finally {
      clearTimeout(timeout)
    }
  }

  /** @private */
  async _httpError (response, context) {
    let detail = ''
    try {
      const text = await response.text()
      detail = text.slice(0, 200)
    } catch {
      detail = response.statusText
    }
    return new CloudHttpError(
      `${response.status} ${context}: ${detail}`,
      response.status,
      detail
    )
  }
}
