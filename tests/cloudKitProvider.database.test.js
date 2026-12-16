import { jest } from '@jest/globals'
import { CloudKitProvider } from '../src/providers/cloudKitProvider.js'
import {
  CloudAuthError,
  CloudStorageError,
  CloudUnavailableError,
  CloudValidationError
} from '../src/errors.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ENCRYPTED_KEY = 'encrypted_master_key_hex'
const RECORD_NAME = 'wallet_backup_key'
const RECORD_TYPE = 'WalletBackup'
const ZONE_NAME = '_defaultZone'
const DESIRED_KEYS = ['encryptionKey', 'savedAt', 'cloudEmail']

const STORED_RECORD = {
  recordName: RECORD_NAME,
  recordType: RECORD_TYPE,
  recordChangeTag: 'change-tag-1',
  fields: {
    encryptionKey: { value: ENCRYPTED_KEY },
    savedAt: { value: '2026-02-25T00:00:00.000Z' },
    cloudEmail: { value: 'user@example.com' }
  }
}

const STORED_PAYLOAD = {
  encryptionKey: ENCRYPTED_KEY,
  savedAt: '2026-02-25T00:00:00.000Z',
  cloudEmail: 'user@example.com'
}

const database = {
  lookupRecord: jest.fn(),
  saveRecord: jest.fn(),
  deleteRecord: jest.fn()
}

function makeProvider (overrides) {
  return new CloudKitProvider({ database, syncRetryDelayMs: 0, ...overrides })
}

async function expectError (promise, ErrorClass, message) {
  const err = await promise.catch((e) => e)
  expect(err).toBeInstanceOf(ErrorClass)
  expect(err.message).toBe(message)
  return err
}

beforeEach(() => {
  jest.clearAllMocks()
  fetchMock.resetMocks()
  database.lookupRecord.mockResolvedValue(STORED_RECORD)
  database.saveRecord.mockResolvedValue(undefined)
  database.deleteRecord.mockResolvedValue(undefined)
})

afterEach(() => {
  expect(fetchMock).not.toHaveBeenCalled()
})

// ---------------------------------------------------------------------------
// Constructor
// ---------------------------------------------------------------------------

describe('CloudKitProvider constructor with a database', () => {
  it('does not require the Web Services options', () => {
    expect(() => new CloudKitProvider({ database })).not.toThrow()
  })

  it('throws when the database does not implement every method', () => {
    const incomplete = { lookupRecord: jest.fn(), saveRecord: jest.fn() }

    expect(() => new CloudKitProvider({ database: incomplete })).toThrow(
      new CloudValidationError(
        'CloudKitConfig.database must implement lookupRecord, saveRecord and deleteRecord'
      )
    )
  })

  it('throws when the database is null', () => {
    expect(() => new CloudKitProvider({ database: null })).toThrow(
      new CloudValidationError(
        'CloudKitConfig.database must implement lookupRecord, saveRecord and deleteRecord'
      )
    )
  })
})

describe('CloudKitProvider constructor without a database', () => {
  const WEB_CONFIG = {
    containerIdentifier: 'iCloud.com.example.app',
    environment: 'development',
    getCloudKitAuth: jest.fn()
  }

  it('throws when containerIdentifier is missing', () => {
    expect(() => new CloudKitProvider({ ...WEB_CONFIG, containerIdentifier: undefined })).toThrow(
      new CloudValidationError(
        'CloudKitConfig.containerIdentifier is required when CloudKitConfig.database is not set'
      )
    )
  })

  it('throws when environment is invalid', () => {
    expect(() => new CloudKitProvider({ ...WEB_CONFIG, environment: 'staging' })).toThrow(
      new CloudValidationError(
        "CloudKitConfig.environment must be 'development' or 'production' when CloudKitConfig.database is not set"
      )
    )
  })

  it('throws when getCloudKitAuth is missing', () => {
    expect(() => new CloudKitProvider({ ...WEB_CONFIG, getCloudKitAuth: undefined })).toThrow(
      new CloudValidationError(
        'CloudKitConfig.getCloudKitAuth is required when CloudKitConfig.database is not set'
      )
    )
  })
})

// ---------------------------------------------------------------------------
// upload
// ---------------------------------------------------------------------------

describe('CloudKitProvider.upload with a database', () => {
  it('saves the backup record, verifies it on the server and returns the payload', async () => {
    const provider = makeProvider({ cloudEmail: 'user@example.com' })

    const payload = await provider.upload(ENCRYPTED_KEY)

    expect(payload.encryptionKey).toBe(ENCRYPTED_KEY)
    expect(payload.cloudEmail).toBe('user@example.com')
    expect(new Date(payload.savedAt).toISOString()).toBe(payload.savedAt)
    expect(database.saveRecord).toHaveBeenCalledTimes(1)
    expect(database.saveRecord).toHaveBeenCalledWith(
      {
        recordType: RECORD_TYPE,
        recordName: RECORD_NAME,
        fields: {
          encryptionKey: { value: ENCRYPTED_KEY },
          savedAt: { value: payload.savedAt },
          cloudEmail: { value: 'user@example.com' }
        }
      },
      ZONE_NAME
    )
    expect(database.lookupRecord).toHaveBeenCalledTimes(2)
    expect(database.lookupRecord).toHaveBeenLastCalledWith(RECORD_NAME, ZONE_NAME, DESIRED_KEYS)
  })

  it('uses the configured record name, record type and zone', async () => {
    const provider = makeProvider({ recordName: 'custom_name', recordType: 'CustomType', zoneName: 'CustomZone' })

    await provider.upload(ENCRYPTED_KEY)

    const [record, zoneName] = database.saveRecord.mock.calls[0]
    expect(record.recordName).toBe('custom_name')
    expect(record.recordType).toBe('CustomType')
    expect(zoneName).toBe('CustomZone')
    expect(database.lookupRecord).toHaveBeenLastCalledWith('custom_name', 'CustomZone', DESIRED_KEYS)
  })

  it('throws a storage error if the record is not found after the write', async () => {
    database.lookupRecord
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)

    await expectError(
      makeProvider().upload(ENCRYPTED_KEY),
      CloudStorageError,
      'CloudKit backup failed: record not found after write'
    )
  })

  it('throws a storage error if the stored key does not match after the write', async () => {
    database.lookupRecord
      .mockResolvedValueOnce(STORED_RECORD)
      .mockResolvedValueOnce({ ...STORED_RECORD, fields: { ...STORED_RECORD.fields, encryptionKey: { value: 'previous_key' } } })

    await expectError(
      makeProvider().upload(ENCRYPTED_KEY),
      CloudStorageError,
      'CloudKit backup failed: stored key does not match after write'
    )
  })

  it('throws an auth error if the database reports that the user is not signed in', async () => {
    const cause = new CloudAuthError('not signed in')
    database.lookupRecord.mockRejectedValueOnce(cause)

    const err = await expectError(
      makeProvider().upload(ENCRYPTED_KEY),
      CloudAuthError,
      'CloudKit user not signed in — authentication failed'
    )
    expect(err.cause).toBe(cause)
    expect(database.saveRecord).not.toHaveBeenCalled()
  })

  it('throws an unavailable error if the database cannot reach CloudKit', async () => {
    database.lookupRecord.mockRejectedValueOnce(new CloudUnavailableError('offline'))

    await expectError(
      makeProvider().upload(ENCRYPTED_KEY),
      CloudUnavailableError,
      'CloudKit is not available. Ensure the user is signed in and CloudKit is enabled.'
    )
    expect(database.saveRecord).not.toHaveBeenCalled()
  })

  it('throws a storage error if the database fails to save the record', async () => {
    database.saveRecord.mockRejectedValueOnce(new CloudStorageError('quota exceeded'))

    await expectError(
      makeProvider().upload(ENCRYPTED_KEY),
      CloudStorageError,
      'Failed to write backup to CloudKit: quota exceeded'
    )
  })

  it('throws an unavailable error if the database loses the connection while saving', async () => {
    database.saveRecord.mockRejectedValueOnce(new CloudUnavailableError('timeout'))

    await expectError(
      makeProvider().upload(ENCRYPTED_KEY),
      CloudUnavailableError,
      'CloudKit service unavailable — Failed to write backup to CloudKit'
    )
  })

  it('throws a storage error if the database throws an unknown error', async () => {
    database.saveRecord.mockRejectedValueOnce(new Error('Native Failure'))

    await expectError(
      makeProvider().upload(ENCRYPTED_KEY),
      CloudStorageError,
      'Failed to write backup to CloudKit: native failure'
    )
  })
})

// ---------------------------------------------------------------------------
// download
// ---------------------------------------------------------------------------

describe('CloudKitProvider.download with a database', () => {
  it('returns the stored backup payload', async () => {
    const payload = await makeProvider().download()

    expect(payload).toEqual(STORED_PAYLOAD)
  })

  it('returns null if no backup record exists', async () => {
    database.lookupRecord.mockResolvedValue(null)

    const payload = await makeProvider().download()

    expect(payload).toBeNull()
  })

  it('retries reads that fail because CloudKit is unavailable', async () => {
    database.lookupRecord
      .mockResolvedValueOnce(STORED_RECORD)
      .mockResolvedValueOnce(STORED_RECORD)
      .mockRejectedValueOnce(new CloudUnavailableError('offline'))
      .mockResolvedValueOnce(STORED_RECORD)

    const payload = await makeProvider().download()

    expect(payload).toEqual(STORED_PAYLOAD)
    expect(database.lookupRecord).toHaveBeenCalledTimes(4)
  })

  it('throws an unavailable error after maxSyncRetries failed reads', async () => {
    database.lookupRecord
      .mockResolvedValueOnce(STORED_RECORD)
      .mockResolvedValueOnce(STORED_RECORD)
      .mockRejectedValue(new CloudUnavailableError('offline'))

    await expectError(
      makeProvider({ maxSyncRetries: 3 }).download(),
      CloudUnavailableError,
      'CloudKit service unavailable — Failed to read backup from CloudKit after 3 attempts'
    )
    expect(database.lookupRecord).toHaveBeenCalledTimes(5)
  })

  it('does not retry reads that fail because the user is not signed in', async () => {
    database.lookupRecord
      .mockResolvedValueOnce(STORED_RECORD)
      .mockResolvedValueOnce(STORED_RECORD)
      .mockRejectedValueOnce(new CloudAuthError('not signed in'))

    await expectError(
      makeProvider().download(),
      CloudAuthError,
      'CloudKit user not signed in — Failed to read backup from CloudKit'
    )
    expect(database.lookupRecord).toHaveBeenCalledTimes(3)
  })

  it('throws a storage error if the database throws an unknown error while checking for the record', async () => {
    database.lookupRecord
      .mockResolvedValueOnce(STORED_RECORD)
      .mockRejectedValueOnce(new Error('Native Failure'))

    await expectError(
      makeProvider().download(),
      CloudStorageError,
      'Failed to read backup from CloudKit: native failure'
    )
  })

  it('throws a storage error if the stored record has an unexpected shape', async () => {
    database.lookupRecord.mockResolvedValue({ ...STORED_RECORD, fields: { encryptionKey: { value: ENCRYPTED_KEY } } })

    await expectError(
      makeProvider().download(),
      CloudStorageError,
      'CloudKit backup payload has an unexpected shape'
    )
  })
})

// ---------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------

describe('CloudKitProvider.delete with a database', () => {
  it('deletes the stored record, passing its change tag', async () => {
    await makeProvider().delete()

    expect(database.deleteRecord).toHaveBeenCalledTimes(1)
    expect(database.deleteRecord).toHaveBeenCalledWith(STORED_RECORD, ZONE_NAME)
  })

  it('does nothing if no backup record exists', async () => {
    database.lookupRecord.mockResolvedValue(null)

    await makeProvider().delete()

    expect(database.deleteRecord).not.toHaveBeenCalled()
  })

  it('throws a storage error if the database fails to delete the record', async () => {
    database.deleteRecord.mockRejectedValueOnce(new CloudStorageError('server refused'))

    await expectError(
      makeProvider().delete(),
      CloudStorageError,
      'Failed to delete backup from CloudKit: server refused'
    )
  })

  it('throws an unavailable error if the database loses the connection while looking up the record', async () => {
    database.lookupRecord
      .mockResolvedValueOnce(STORED_RECORD)
      .mockRejectedValueOnce(new CloudUnavailableError('offline'))

    await expectError(
      makeProvider().delete(),
      CloudUnavailableError,
      'CloudKit service unavailable — Failed to delete backup from CloudKit'
    )
    expect(database.deleteRecord).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// isAvailable / exists
// ---------------------------------------------------------------------------

describe('CloudKitProvider.isAvailable with a database', () => {
  it('returns true if the database can read from CloudKit', async () => {
    expect(await makeProvider().isAvailable()).toBe(true)
  })

  it('returns false if the database cannot read from CloudKit', async () => {
    database.lookupRecord.mockRejectedValueOnce(new CloudAuthError('not signed in'))

    expect(await makeProvider().isAvailable()).toBe(false)
  })
})

describe('CloudKitProvider.exists with a database', () => {
  it('returns true if a backup record exists', async () => {
    expect(await makeProvider().exists()).toBe(true)
  })

  it('returns false if no backup record exists', async () => {
    database.lookupRecord.mockResolvedValue(null)

    expect(await makeProvider().exists()).toBe(false)
  })

  it('returns false if the database throws', async () => {
    database.lookupRecord.mockRejectedValue(new Error('crash'))

    expect(await makeProvider().exists()).toBe(false)
  })
})
