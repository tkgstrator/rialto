import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { getPrismaClient } from '../../../src/db/client'
import { AuthMode, Prisma } from '../../../src/generated/prisma/client'
import dayjs from '../../../src/lib/dayjs'
import type { ClaudeUsage, CodexUsage, GeminiUsage } from '../../../src/schemas/api/usage'
import {
  mapClaudeToQuota,
  mapCodexToQuota,
  mapGeminiToQuota,
  refreshQuotaSnapshots
} from '../../../src/services/routing-scheduler/collector'
import { encryptionKey, encryptString } from '../../../src/services/subscription-account-sync/crypto'
import { recordUsageSnapshots } from '../../../src/services/usage-history-service'
import { __clearUsageCachesForTest, __seedClaudeCacheForTest } from '../../../src/services/usage-service'
import { HAS_DB, resetDbTables, teardownPrisma } from '../../db/helpers'

const NOW = new Date('2026-08-11T21:00:00.000Z')
const CLAUDE_FIVE_HOUR_SECONDS = 5 * 60 * 60
const CLAUDE_WEEKLY_SECONDS = 7 * 24 * 60 * 60

const emptyClaude: ClaudeUsage = {
  subAccountId: 'sa_1',
  accountLabel: 'anna',
  fiveHour: null,
  sevenDay: null,
  sevenDaySonnet: null,
  sevenDayOpus: null,
  weeklyScoped: [],
  extraUsageEnabled: false,
  capturedAt: NOW.toISOString()
}

const fullClaude: ClaudeUsage = {
  subAccountId: 'sa_1',
  accountLabel: 'anna',
  fiveHour: { utilization: 42.5, resetsAt: '2026-08-11T22:00:00.000Z' },
  sevenDay: { utilization: 12.0, resetsAt: '2026-08-18T00:00:00.000Z' },
  sevenDaySonnet: null,
  sevenDayOpus: null,
  weeklyScoped: [
    { modelName: 'Fable', utilization: 7.3, resetsAt: '2026-08-18T00:00:00.000Z' },
    { modelName: 'Opus', utilization: 55.0, resetsAt: '2026-08-18T00:00:00.000Z' }
  ],
  extraUsageEnabled: false,
  capturedAt: NOW.toISOString()
}

const emptyCodex: CodexUsage = {
  subAccountId: 'sa_2',
  accountLabel: 'bob',
  planType: null,
  primary: null,
  secondary: null,
  capturedAt: NOW.toISOString()
}

const fullCodex: CodexUsage = {
  subAccountId: 'sa_2',
  accountLabel: 'bob',
  planType: 'plus',
  primary: {
    usedPercent: 30.0,
    resetAt: '2026-08-11T22:15:00.000Z',
    windowSeconds: 18_000
  },
  secondary: {
    usedPercent: 80.0,
    resetAt: '2026-08-18T00:00:00.000Z',
    windowSeconds: 604_800
  },
  capturedAt: NOW.toISOString()
}

test('mapClaudeToQuota with empty usage → all window fields null and empty scoped', () => {
  const out = mapClaudeToQuota(emptyClaude, NOW)
  expect(out.fiveHourUsed).toBeNull()
  expect(out.fiveHourLimit).toBeNull()
  expect(out.fiveHourResetAt).toBeNull()
  expect(out.fiveHourWindowSeconds).toBeNull()
  expect(out.weeklyUsed).toBeNull()
  expect(out.weeklyLimit).toBeNull()
  expect(out.weeklyResetAt).toBeNull()
  expect(out.weeklyWindowSeconds).toBeNull()
  // JsonNull sentinel (not an empty object) — round-trips as JSONB null.
  expect(out.scopedWindows).toBeDefined()
  expect(out.quotaRefreshedAt).toEqual(NOW)
})

test('mapClaudeToQuota with populated windows → pct + limit=100 + fixed window seconds', () => {
  const out = mapClaudeToQuota(fullClaude, NOW)
  expect(out.fiveHourUsed).toBe(42.5)
  expect(out.fiveHourLimit).toBe(100)
  expect(out.fiveHourResetAt).toEqual(new Date('2026-08-11T22:00:00.000Z'))
  expect(out.fiveHourWindowSeconds).toBe(CLAUDE_FIVE_HOUR_SECONDS)
  expect(out.weeklyUsed).toBe(12)
  expect(out.weeklyLimit).toBe(100)
  expect(out.weeklyResetAt).toEqual(new Date('2026-08-18T00:00:00.000Z'))
  expect(out.weeklyWindowSeconds).toBe(CLAUDE_WEEKLY_SECONDS)
})

test('mapClaudeToQuota emits scopedWindows keyed by slug with used/limit/resetAt', () => {
  const out = mapClaudeToQuota(fullClaude, NOW)
  // slug convention mirrors scopedMetricKey without the "claude.seven_day_scoped." prefix.
  const scoped = out.scopedWindows as Record<string, { used: number; limit: number; resetAt: string | null }>
  expect(scoped.fable).toEqual({ used: 7.3, limit: 100, resetAt: '2026-08-18T00:00:00.000Z' })
  expect(scoped.opus).toEqual({ used: 55.0, limit: 100, resetAt: '2026-08-18T00:00:00.000Z' })
})

test('mapCodexToQuota with empty usage → all window fields null', () => {
  const out = mapCodexToQuota(emptyCodex, NOW)
  expect(out.fiveHourUsed).toBeNull()
  expect(out.fiveHourLimit).toBeNull()
  expect(out.fiveHourResetAt).toBeNull()
  expect(out.fiveHourWindowSeconds).toBeNull()
  expect(out.weeklyUsed).toBeNull()
  expect(out.weeklyLimit).toBeNull()
  expect(out.weeklyResetAt).toBeNull()
  expect(out.weeklyWindowSeconds).toBeNull()
})

test('mapCodexToQuota preserves upstream window_seconds (not a Claude-style constant)', () => {
  const out = mapCodexToQuota(fullCodex, NOW)
  expect(out.fiveHourUsed).toBe(30)
  expect(out.fiveHourLimit).toBe(100)
  expect(out.fiveHourWindowSeconds).toBe(18_000)
  expect(out.weeklyUsed).toBe(80)
  expect(out.weeklyLimit).toBe(100)
  expect(out.weeklyWindowSeconds).toBe(604_800)
})

test('mapClaudeToQuota with only 5h window populated → weekly stays fully null', () => {
  const partial: ClaudeUsage = {
    ...emptyClaude,
    fiveHour: { utilization: 75.0, resetsAt: '2026-08-11T22:00:00.000Z' }
  }
  const out = mapClaudeToQuota(partial, NOW)
  expect(out.fiveHourUsed).toBe(75)
  expect(out.fiveHourLimit).toBe(100)
  expect(out.weeklyUsed).toBeNull()
  expect(out.weeklyLimit).toBeNull()
  expect(out.weeklyResetAt).toBeNull()
})

test('mapClaudeToQuota tolerates a malformed resetsAt string by mapping to null', () => {
  const bad: ClaudeUsage = {
    ...emptyClaude,
    fiveHour: { utilization: 10, resetsAt: 'not-an-iso' }
  }
  const out = mapClaudeToQuota(bad, NOW)
  expect(out.fiveHourUsed).toBe(10)
  expect(out.fiveHourResetAt).toBeNull()
})

const geminiUsage = (over: Partial<GeminiUsage> = {}): GeminiUsage => ({
  subAccountId: 'sa_3',
  accountLabel: 'me@example.com',
  plan: 'ai-ultra',
  windows: [
    { modelId: 'gemini-3-pro', utilization: 20, resetsAt: '2026-08-12T00:00:00.000Z' },
    { modelId: 'gemini-3-flash', utilization: 75, resetsAt: '2026-08-12T00:00:00.000Z' }
  ],
  capturedAt: NOW.toISOString(),
  ...over
})

test('mapGeminiToQuota: the account-wide slots carry the tightest model', () => {
  // An account whose last usable model is spent must not look free to the
  // budget, so the widest used percentage stands for the account.
  const out = mapGeminiToQuota(geminiUsage(), NOW)
  expect(out.fiveHourUsed).toBe(75)
  expect(out.fiveHourLimit).toBe(100)
  expect(out.weeklyUsed).toBe(75)
  expect(out.fiveHourResetAt).toEqual(new Date('2026-08-12T00:00:00.000Z'))
  // Daily allowance, not Claude's 5h / 7d.
  expect(out.fiveHourWindowSeconds).toBe(86_400)
  expect(out.weeklyWindowSeconds).toBe(86_400)
  expect(out.quotaRefreshedAt).toBe(NOW)
})

test('mapGeminiToQuota: every model keeps its own window, keyed by slug', () => {
  const out = mapGeminiToQuota(geminiUsage(), NOW)
  expect(out.scopedWindows).toEqual({
    gemini_3_pro: { used: 20, limit: 100, resetAt: '2026-08-12T00:00:00.000Z' },
    gemini_3_flash: { used: 75, limit: 100, resetAt: '2026-08-12T00:00:00.000Z' }
  })
})

test('mapGeminiToQuota with no windows → nulls, not zeros', () => {
  const out = mapGeminiToQuota(geminiUsage({ windows: [] }), NOW)
  expect(out.fiveHourUsed).toBeNull()
  expect(out.weeklyUsed).toBeNull()
  expect(out.fiveHourResetAt).toBeNull()
  expect(out.scopedWindows).toBe(Prisma.JsonNull)
})

// Only the delegate the collector touches, recording what it was asked to write.
const recordingPrisma = () => {
  const writes: Array<{ subAccountId: string; quotaRefreshedAt: Date }> = []
  const prisma = {
    subAccountQuota: {
      upsert: async (args: { where: { subAccountId: string }; update: { quotaRefreshedAt: Date } }) => {
        writes.push({ subAccountId: args.where.subAccountId, quotaRefreshedAt: args.update.quotaRefreshedAt })
      }
    }
  }
  return { writes, prisma }
}

test('refreshQuotaSnapshots stamps each row with when the reading was taken, not when it was written', async () => {
  const { writes, prisma } = recordingPrisma()
  await refreshQuotaSnapshots(
    {
      claude: [{ subAccountId: 'c', usage: { ...fullClaude, capturedAt: '2026-08-11T20:56:00.000Z' } }],
      codex: [{ subAccountId: 'x', usage: { ...fullCodex, capturedAt: '2026-08-11T20:57:00.000Z' } }],
      gemini: [{ subAccountId: 'g', usage: geminiUsage({ capturedAt: '2026-08-11T20:58:00.000Z' }) }]
    },
    // @ts-expect-error minimal stub
    prisma
  )
  expect(writes).toEqual([
    { subAccountId: 'c', quotaRefreshedAt: dayjs('2026-08-11T20:56:00.000Z').toDate() },
    { subAccountId: 'x', quotaRefreshedAt: dayjs('2026-08-11T20:57:00.000Z').toDate() },
    { subAccountId: 'g', quotaRefreshedAt: dayjs('2026-08-11T20:58:00.000Z').toDate() }
  ])
})

test('refreshQuotaSnapshots writes neither a failed poll nor a reading with no capture time', async () => {
  const { writes, prisma } = recordingPrisma()
  const out = await refreshQuotaSnapshots(
    {
      claude: [
        { subAccountId: 'c_ok', usage: fullClaude },
        { subAccountId: 'c_bad', usage: fullClaude },
        { subAccountId: 'c_undated', usage: { ...fullClaude, capturedAt: 'not-a-date' } }
      ],
      codex: [{ subAccountId: 'x_bad', usage: fullCodex }],
      gemini: [{ subAccountId: 'g_bad', usage: geminiUsage() }],
      failed: ['c_bad', 'x_bad', 'g_bad']
    },
    // @ts-expect-error minimal stub
    prisma
  )
  expect(writes.map((w) => w.subAccountId)).toEqual(['c_ok'])
  expect(out).toEqual({ refreshed: 1, failed: 0 })
})

// DB-gated: both paths poll for themselves, through the real token reader.
describe.skipIf(!HAS_DB)('cached readings', () => {
  const originalFetch = globalThis.fetch

  const failUpstream = (): void => {
    const fake = async (): Promise<Response> => new Response('{}', { status: 500 })
    globalThis.fetch = Object.assign(fake, { preconnect: originalFetch.preconnect })
  }

  const seedAccount = async (): Promise<string> => {
    const prisma = getPrismaClient()
    const provider = await prisma.provider.create({
      data: { name: 'claude-code', apiBaseUrl: 'https://api.anthropic.com', authMode: AuthMode.subscription }
    })
    const account = await prisma.subAccount.create({
      data: {
        providerId: provider.id,
        sourcePath: 'oauth:test:anna',
        label: 'anna',
        accessTokenEnc: encryptString('tok-anna', encryptionKey()),
        expiresAt: dayjs('2099-01-01T00:00:00.000Z').toDate()
      }
    })
    return account.id
  }

  // `cachedAt` is what the TTL is measured against.
  const seedCache = (subAccountId: string, capturedAt: string, cachedAt: number): void =>
    __seedClaudeCacheForTest(subAccountId, { ...fullClaude, subAccountId, capturedAt }, cachedAt)

  beforeEach(async () => {
    process.env.RIALTO_ACCOUNT_ENCRYPTION_KEY = 'ab'.repeat(32)
    await resetDbTables()
    __clearUsageCachesForTest()
    failUpstream()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  afterAll(async () => {
    delete process.env.RIALTO_ACCOUNT_ENCRYPTION_KEY
    __clearUsageCachesForTest()
    await teardownPrisma()
  })

  test('the collector keeps the capture time of a cache hit', async () => {
    const id = await seedAccount()
    const capturedAt = dayjs().subtract(4, 'minute').toISOString()
    seedCache(id, capturedAt, dayjs(capturedAt).valueOf())

    expect(await refreshQuotaSnapshots()).toEqual({ refreshed: 1, failed: 0 })
    const row = await getPrismaClient().subAccountQuota.findUnique({ where: { subAccountId: id } })
    expect(row?.quotaRefreshedAt?.toISOString()).toBe(capturedAt)
  })

  test('the collector skips the cached value of a failed poll', async () => {
    const id = await seedAccount()
    seedCache(id, dayjs().subtract(5, 'minute').toISOString(), 0)

    expect(await refreshQuotaSnapshots()).toEqual({ refreshed: 0, failed: 0 })
    expect(await getPrismaClient().subAccountQuota.count()).toBe(0)
  })

  // 5.5 minutes old: past the cache TTL, still inside the history's own
  // staleness allowance, so only the failed flag can keep it out.
  test('the history job records nothing from the cached value of a failed poll', async () => {
    const id = await seedAccount()
    seedCache(id, dayjs().subtract(330, 'second').toISOString(), 0)

    await recordUsageSnapshots()

    const prisma = getPrismaClient()
    expect(await prisma.usageSnapshot.count()).toBe(0)
    expect(await prisma.subAccountUsage.count()).toBe(0)
    expect(await prisma.subAccountQuota.count()).toBe(0)
  })
})
