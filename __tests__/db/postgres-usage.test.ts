/** Raw SQL aggregation of the request log, and batched retention pruning. */
import { expect, test } from 'bun:test'
import { prismaUsageStore } from '@/api/admin/usage'
import { getPrismaClient } from '@/db/client'
import { pruneExpiredRecords } from '@/db/retention'
import dayjs from '@/lib/dayjs'
import { describePostgres } from './postgres'

describePostgres('PostgreSQL 17 stores integration', () => {
  test('prismaUsageStore.aggregate bins by 15 minutes, counts midstream errorCode, and excludes 499', async () => {
    const prisma = getPrismaClient()
    const slotBase = dayjs('2026-12-29T10:00:00.000Z')
    const baseRow = {
      vendor: 'anthropic' as const,
      requestedModel: 'claude-sonnet',
      upstreamModel: 'claude-sonnet-4-5',
      surface: 'openai-chat',
      modality: 'chat' as const,
      durationMs: 120
    }

    await prisma.requestLog.createMany({
      data: [
        {
          ...baseRow,
          status: 200,
          failoverCount: 0,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 20,
          cacheWriteTokens: 10,
          costUsd: 0.25,
          errorCode: null,
          createdAt: slotBase.add(2, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 200,
          failoverCount: 0,
          inputTokens: 40,
          outputTokens: 10,
          costUsd: null,
          errorCode: null,
          createdAt: slotBase.add(5, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 200,
          failoverCount: 1,
          inputTokens: 30,
          outputTokens: 5,
          costUsd: null,
          errorCode: 'upstream_error',
          createdAt: slotBase.add(7, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 499,
          failoverCount: 0,
          inputTokens: 10,
          outputTokens: 0,
          costUsd: null,
          errorCode: null,
          createdAt: slotBase.add(9, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 499,
          failoverCount: 0,
          inputTokens: 10,
          outputTokens: 0,
          costUsd: null,
          errorCode: 'upstream_error',
          createdAt: slotBase.add(10, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 502,
          failoverCount: 2,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: null,
          errorCode: 'upstream_error',
          createdAt: slotBase.add(12, 'minute').toDate()
        }
      ]
    })

    const slots = await prismaUsageStore.aggregate(slotBase.subtract(1, 'minute').toDate())
    expect(slots).toHaveLength(1)
    expect(slots[0]).toEqual({
      slotStart: slotBase.toDate(),
      model: 'claude-sonnet',
      requests: 6,
      // 200 + midstream errorCode and 502 count; both 499 cancellations are excluded.
      errors: 2,
      failovers: 3,
      inputTokens: 190,
      outputTokens: 65,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      costUsd: 0.25,
      // Only the successful 200 row with costUsd === null and errorCode === null is unpriced.
      unpriced: 1
    })
  })

  test('pruneExpiredRecords removes old rows in bounded batches while keeping recent rows', async () => {
    const prisma = getPrismaClient()
    const now = dayjs('2026-12-30T00:00:00.000Z')
    const account = await prisma.account.create({
      data: { name: 'retention-acct', kind: 'cli_harness', vendor: 'agy_cli' }
    })

    const oldLogTime = now.subtract(95, 'day').toDate()
    const freshLogTime = now.subtract(5, 'day').toDate()
    await prisma.requestLog.createMany({
      data: [
        ...Array.from({ length: 5 }, (_, index) => ({
          vendor: 'anthropic' as const,
          requestedModel: `old-${index}`,
          upstreamModel: 'claude-sonnet',
          surface: 'openai-chat',
          status: 200,
          durationMs: 50,
          createdAt: oldLogTime
        })),
        ...Array.from({ length: 2 }, (_, index) => ({
          vendor: 'anthropic' as const,
          requestedModel: `fresh-${index}`,
          upstreamModel: 'claude-sonnet',
          surface: 'openai-chat',
          status: 200,
          durationMs: 50,
          createdAt: freshLogTime
        }))
      ]
    })

    const oldSnapTime = now.subtract(20, 'day').toDate()
    const freshSnapTime = now.subtract(2, 'day').toDate()
    await prisma.accountQuotaSnapshot.createMany({
      data: [
        ...Array.from({ length: 5 }, (_, index) => ({
          accountId: account.id,
          windowKey: `old-w-${index}`,
          utilizationPct: 50,
          capturedAt: oldSnapTime
        })),
        ...Array.from({ length: 2 }, (_, index) => ({
          accountId: account.id,
          windowKey: `fresh-w-${index}`,
          utilizationPct: 25,
          capturedAt: freshSnapTime
        }))
      ]
    })

    const result = await pruneExpiredRecords(prisma, {
      logRetentionDays: 90,
      quotaSnapshotRetentionDays: 14,
      batchSize: 2,
      now: now.toDate()
    })
    expect(result).toEqual({ requestLogsDeleted: 5, quotaSnapshotsDeleted: 5 })
    expect(await prisma.requestLog.count()).toBe(2)
    expect(await prisma.accountQuotaSnapshot.count()).toBe(2)
  })
})
