/**
 * A parked subscription provider coming back before its weekly reset.
 *
 * With every Claude account's week spent, one 429 parks the whole provider
 * until the first reset, days out. When the vendor resets an account early,
 * the next tick has to notice: otherwise every request keeps going to the
 * API-key provider behind it while the subscription sits idle. The other
 * half is what must NOT lift the mark: a reading that is old, partial or
 * belongs to an account nobody can use.
 */

import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { buildFailoverChain } from '../../../src/api/v1/candidate-chain'
import type { RoutePlan } from '../../../src/api/v1/route-plan'
import { getPrismaClient } from '../../../src/db/client'
import dayjs from '../../../src/lib/dayjs'
import { AnthropicTransformer } from '../../../src/llms/transformers/anthropic'
import {
  clearAccountExhaustion,
  clearModelExhaustion,
  clearProviderExhaustion,
  isAccountExhausted,
  isModelExhausted,
  isProviderExhausted,
  markAccountExhausted,
  markModelExhausted,
  markProviderExhausted,
  markProviderQuotaExhausted
} from '../../../src/services/failover-state'
import { republishRoutingSnapshot, runSchedulerTick } from '../../../src/services/routing-scheduler'
import { reconcileProviderMarks } from '../../../src/services/routing-scheduler/provider-recovery'
import { __resetSchedulerStateForTest } from '../../../src/services/routing-scheduler/state'
import type { AccountQuotaView, QuotaWindowState } from '../../../src/services/routing-scheduler/types'
import { HAS_DB, resetDbTables, teardownPrisma } from '../../db/helpers'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const MARKED_AT = dayjs('2026-12-22T00:00:00.000Z').valueOf()
const NOW = MARKED_AT + 10 * MINUTE

const OPUS = 'claude-code,claude-opus-5-5'
const KEYED = 'anthropic,claude-opus-5-5'

const chainOf = (): string[] => {
  const transformer = new AnthropicTransformer()
  const plan: RoutePlan = {
    routedBody: { model: 'claude-opus-5-5', messages: [] },
    headers: {},
    transformersByName: new Map([['anthropic', transformer]]),
    defaultTransformer: transformer,
    route: 'passthrough',
    primaryModel: OPUS,
    isSubagent: false,
    fallbacks: [KEYED],
    path: '/v1/messages',
    search: '',
    accountSessionKey: 'recovery'
  }
  return buildFailoverChain(plan)
}

const fiveHour = (used: number): QuotaWindowState => ({
  used,
  limit: 100,
  resetAt: NOW + 2 * HOUR,
  windowLengthMs: 5 * HOUR
})
const week = (used: number): QuotaWindowState => ({
  used,
  limit: 100,
  resetAt: NOW + 3 * DAY,
  windowLengthMs: 7 * DAY
})
const account = (id: string, over: Partial<AccountQuotaView> = {}): AccountQuotaView => ({
  subAccountId: id,
  providerName: 'claude-code',
  kind: 'claude',
  fiveHour: fiveHour(0),
  weekly: week(5),
  refreshedAt: NOW - MINUTE,
  stale: false,
  ...over
})
const SPENT = { fiveHour: fiveHour(100), weekly: week(100) }
const PEERS = [account('b', SPENT), account('c', SPENT)]
const ALL = new Set(['a', 'b', 'c'])

// Park the provider the way the chain walker does, then move the clock on.
const park = (until = MARKED_AT + 3 * DAY): void => {
  setSystemTime(dayjs(MARKED_AT).toDate())
  markProviderQuotaExhausted('claude-code', until)
  setSystemTime(dayjs(NOW).toDate())
}

const cleanUp = (): void => {
  setSystemTime()
  clearProviderExhaustion('claude-code')
  clearProviderExhaustion('anthropic')
  clearModelExhaustion('claude-code', 'claude-fable-5')
  for (const id of ALL) clearAccountExhaustion(id)
}

afterEach(cleanUp)

describe('reconcileProviderMarks', () => {
  test('one recovered account of three puts the subscription back at the head of the chain', () => {
    park()
    expect(chainOf()).toEqual([KEYED])
    reconcileProviderMarks([account('a'), ...PEERS], ALL, NOW)
    expect(chainOf()).toEqual([OPUS, KEYED])
  })

  const refused: [string, Partial<AccountQuotaView>][] = [
    ['a reading from before the mark', { refreshedAt: MARKED_AT - 1 }],
    ['a reading taken as the mark was made', { refreshedAt: MARKED_AT }],
    ['an account never read', { refreshedAt: null }],
    ['a reading with no windows', { fiveHour: null, weekly: null }],
    ['a free 5-hour window with the weekly one missing', { weekly: null }],
    ['a free weekly window with the 5-hour one spent', { fiveHour: fiveHour(100) }],
    ['a free 5-hour window with the weekly one spent', { weekly: week(100) }],
    ['a window with no limit to compare against', { weekly: { ...week(0), limit: 0 } }],
    ["another provider's account", { providerName: 'claude-other' }]
  ]
  test.each(refused)('%s does not lift the mark', (_name, over) => {
    park()
    reconcileProviderMarks([account('a', over), ...PEERS], ALL, NOW)
    expect(chainOf()).toEqual([KEYED])
  })

  test('a reading gone stale does not lift the mark, though it is later than it', () => {
    park()
    const later = NOW + 16 * MINUTE
    setSystemTime(dayjs(later).toDate())
    reconcileProviderMarks([account('a', { refreshedAt: NOW })], ALL, later)
    expect(isProviderExhausted('claude-code')).toBe(true)
  })

  test('an account the picker cannot use does not lift the mark', () => {
    park()
    reconcileProviderMarks([account('a'), ...PEERS], new Set(['b', 'c']), NOW)
    expect(isProviderExhausted('claude-code')).toBe(true)
  })

  test('a missing 5-hour window is tolerated only when the mark outlasts one', () => {
    park(NOW + 4 * HOUR)
    reconcileProviderMarks([account('a', { fiveHour: null })], ALL, NOW)
    expect(isProviderExhausted('claude-code')).toBe(true)
    park()
    reconcileProviderMarks([account('a', { fiveHour: null })], ALL, NOW)
    expect(isProviderExhausted('claude-code')).toBe(false)
  })

  const nearAndFar = [
    ['days before the deadline', MARKED_AT + 3 * DAY],
    ['under five hours before it', NOW + HOUR]
  ] as const
  test.each(nearAndFar)('a weekly-only Codex plan, its week in the first slot, recovers %s', (_name, until) => {
    park(until)
    reconcileProviderMarks([account('a', { kind: 'codex', fiveHour: week(100), weekly: null })], ALL, NOW)
    expect(isProviderExhausted('claude-code')).toBe(true)
    reconcileProviderMarks([account('a', { kind: 'codex', fiveHour: week(5), weekly: null })], ALL, NOW)
    expect(isProviderExhausted('claude-code')).toBe(false)
  })

  test('a first slot not explicitly a week long is not taken for a weekly-only plan', () => {
    park()
    const untimed = { ...week(5), windowLengthMs: null }
    reconcileProviderMarks([account('a', { kind: 'codex', fiveHour: untimed, weekly: null })], ALL, NOW)
    reconcileProviderMarks([account('a', { kind: 'codex', fiveHour: fiveHour(5), weekly: null })], ALL, NOW)
    expect(isProviderExhausted('claude-code')).toBe(true)
  })

  const refusals = [
    ['after', NOW - 30_000],
    ['at the same moment as', NOW - MINUTE]
  ] as const
  test.each(refusals)('the only recovered account, refused %s its reading, keeps both marks', (_name, refusedAt) => {
    park()
    setSystemTime(dayjs(refusedAt).toDate())
    markAccountExhausted('a')
    setSystemTime(dayjs(NOW).toDate())
    reconcileProviderMarks([account('a'), ...PEERS], ALL, NOW)
    expect(isProviderExhausted('claude-code')).toBe(true)
    expect(isAccountExhausted('a')).toBe(true)
  })

  test('a second recovered account that was not refused still lifts the provider', () => {
    park()
    setSystemTime(dayjs(NOW - 30_000).toDate())
    markAccountExhausted('a')
    setSystemTime(dayjs(NOW).toDate())
    reconcileProviderMarks([account('a'), account('b'), account('c', SPENT)], ALL, NOW)
    expect(isProviderExhausted('claude-code')).toBe(false)
    expect(isAccountExhausted('a')).toBe(true)
  })

  test('a later 429 re-dates the mark, so the reading before it no longer counts', () => {
    park()
    markProviderQuotaExhausted('claude-code')
    reconcileProviderMarks([account('a'), ...PEERS], ALL, NOW)
    expect(isProviderExhausted('claude-code')).toBe(true)
  })

  test('the recovered account loses its own mark; its spent peers and model marks keep theirs', () => {
    park()
    setSystemTime(dayjs(MARKED_AT).toDate())
    for (const id of ALL) markAccountExhausted(id, MARKED_AT + 3 * DAY)
    markModelExhausted('claude-code', 'claude-fable-5', MARKED_AT + 3 * DAY)
    setSystemTime(dayjs(NOW).toDate())
    reconcileProviderMarks([account('a'), ...PEERS], ALL, NOW)
    expect([...ALL].map(isAccountExhausted)).toEqual([false, true, true])
    expect(isModelExhausted('claude-code', 'claude-fable-5')).toBe(true)
    expect(isModelExhausted('claude-code', 'claude-opus-5-5')).toBe(false)
  })

  test('a spend-cap cooldown is not a quota mark and stays', () => {
    setSystemTime(dayjs(NOW - 2 * MINUTE).toDate())
    markProviderExhausted('anthropic')
    markProviderExhausted('claude-code')
    setSystemTime(dayjs(NOW).toDate())
    reconcileProviderMarks([account('a'), account('k', { providerName: 'anthropic' })], new Set(['a', 'k']), NOW)
    expect(isProviderExhausted('anthropic')).toBe(true)
    expect(isProviderExhausted('claude-code')).toBe(true)
  })
})

// The wiring: what a real tick reads off the tables, eligibility included.
describe.skipIf(!HAS_DB)('a scheduler tick', () => {
  beforeEach(async () => {
    await resetDbTables()
    __resetSchedulerStateForTest()
  })

  afterAll(async () => {
    __resetSchedulerStateForTest()
    await teardownPrisma()
  })

  // Three spent accounts and the mark they led to, ten minutes ago; then one
  // of them is read under its limits.
  const seedRecovery = async (
    over: { enabled?: boolean; authStatus?: 'live' | 'invalid' } = {},
    providerEnabled = true
  ): Promise<void> => {
    const prisma = getPrismaClient()
    const provider = await prisma.provider.create({
      data: {
        name: 'claude-code',
        apiBaseUrl: 'https://api.anthropic.com/v1/messages',
        authMode: 'subscription',
        enabled: providerEnabled
      }
    })
    await prisma.model.create({ data: { providerId: provider.id, name: 'claude-opus-5-5', enabled: true } })
    const real = dayjs()
    for (const used of [5, 100, 100]) {
      const row = await prisma.subAccount.create({
        data: {
          providerId: provider.id,
          sourcePath: `oauth:test:${crypto.randomUUID()}`,
          label: `used-${used}`,
          ...(used === 5 ? over : {})
        }
      })
      await prisma.subAccountQuota.create({
        data: {
          subAccountId: row.id,
          fiveHourUsed: 0,
          fiveHourLimit: 100,
          weeklyUsed: used,
          weeklyLimit: 100,
          weeklyResetAt: real.add(3, 'day').toDate(),
          quotaRefreshedAt: real.subtract(1, 'minute').toDate()
        }
      })
    }
    setSystemTime(real.subtract(10, 'minute').toDate())
    markProviderQuotaExhausted('claude-code', real.add(3, 'day').valueOf())
    setSystemTime()
    expect(chainOf()).toEqual([KEYED])
  }

  test('the periodic tick restores the subscription', async () => {
    await seedRecovery()
    expect(await runSchedulerTick()).not.toBeNull()
    expect(chainOf()).toEqual([OPUS, KEYED])
  })

  test('the republish after a manual refresh restores it too', async () => {
    await seedRecovery()
    expect(await republishRoutingSnapshot()).not.toBeNull()
    expect(chainOf()).toEqual([OPUS, KEYED])
  })

  test('a switched-off account does not', async () => {
    await seedRecovery({ enabled: false })
    expect(await republishRoutingSnapshot()).not.toBeNull()
    expect(chainOf()).toEqual([KEYED])
  })

  test('an account on a switched-off provider does not', async () => {
    await seedRecovery({}, false)
    expect(await republishRoutingSnapshot()).not.toBeNull()
    expect(chainOf()).toEqual([KEYED])
  })

  test('an account with refused credentials does not', async () => {
    await seedRecovery({ authStatus: 'invalid' })
    expect(await republishRoutingSnapshot()).not.toBeNull()
    expect(chainOf()).toEqual([KEYED])
  })
})
