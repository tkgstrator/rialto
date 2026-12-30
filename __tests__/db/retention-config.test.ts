import { describe, expect, test } from 'bun:test'
import { readRetentionConfig } from '@/db/retention'
import { withEnv } from '../core/env-vars'

describe('retention config fail-closed validation', () => {
  test.each(['0', '-1', '1.5', 'not-a-number', '3651'])(
    'throws on invalid RIALTO_LOG_RETENTION_DAYS=%s',
    async (bad) => {
      await withEnv({ RIALTO_LOG_RETENTION_DAYS: bad }, () => {
        expect(() => readRetentionConfig()).toThrow(/RIALTO_LOG_RETENTION_DAYS must be an integer between 1 and 3650/)
      })
    }
  )

  test.each(['0', '-7', '2.25', 'abc', '4000'])(
    'throws on invalid RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS=%s',
    async (bad) => {
      await withEnv({ RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS: bad }, () => {
        expect(() => readRetentionConfig()).toThrow(
          /RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS must be an integer between 1 and 3650/
        )
      })
    }
  )

  test('accepts valid integer retention env vars', async () => {
    await withEnv({ RIALTO_LOG_RETENTION_DAYS: '30', RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS: '7' }, () => {
      expect(readRetentionConfig()).toEqual({ logRetentionDays: 30, quotaSnapshotRetentionDays: 7 })
    })
  })
})
