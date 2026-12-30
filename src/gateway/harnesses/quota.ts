/**
 * Asks each CLI whether its account is still signed in and how much of its
 * quota is used, and keeps the answers in Postgres.
 */
import { CLI_VENDORS } from '@/core/vendors'
import { getPrismaClient } from '@/db/client'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import type { AccountProbe, AuthCheck } from '../providers/base'
import { getCliProvider } from '../providers/cli-registry'
import type { HarnessAccount } from './types'
import { vendorRefusal } from './vendor-gate'

const DEFAULT_INTERVAL_MS = 5 * 60_000

export { parseAgyUsage } from '../providers/agy-cli'
export type { AccountProbe, AuthCheck } from '../providers/base'
export { parseClaudeStatus } from '../providers/claude-cli'

// ---------------------------------------------------------------- saving

export interface ProbeStore {
  listAccounts: () => Promise<HarnessAccount[]>
  save: (accountId: string, probe: AccountProbe, startedAtMs: number) => Promise<void>
}

/** True only when no newer auth check or login occurred after the probe started. */
export const shouldMarkInvalid = (authCheckedAt: Date | null, startedAtMs: number): boolean =>
  authCheckedAt === null || authCheckedAt.getTime() < startedAtMs

export const probeAccountWhere = (accountId: string, auth: AuthCheck, startedAtMs: number) =>
  auth.state === 'invalid' || auth.state === 'live'
    ? { id: accountId, OR: [{ authCheckedAt: null }, { authCheckedAt: { lt: dayjs(startedAtMs).toDate() } }] }
    : { id: accountId }

/**
 * "present" and "unknown" change nothing. Lifting `invalid` on the strength
 * of a file being there would send traffic back to a refused account every
 * five minutes.
 */
const authUpdate = (auth: AuthCheck, now: Date) => {
  if (auth.state === 'live') return { authStatus: 'live', authError: null, authCheckedAt: now } as const
  if (auth.state === 'invalid') return { authStatus: 'invalid', authError: auth.reason, authCheckedAt: now } as const
  return {}
}

export const prismaProbeStore: ProbeStore = {
  listAccounts: () =>
    getPrismaClient().account.findMany({
      where: { kind: 'cli_harness', enabled: true, vendor: { in: [...CLI_VENDORS] } },
      select: { id: true, vendor: true, secretEnc: true }
    }),
  save: async (accountId, { auth, quota }, startedAtMs) => {
    const now = dayjs().toDate()
    const prisma = getPrismaClient()
    const data = {
      ...authUpdate(auth, now),
      ...(quota === null ? {} : { quotaJson: quota, quotaUpdatedAt: now })
    }
    if (Object.keys(data).length === 0) return
    const where = probeAccountWhere(accountId, auth, startedAtMs)
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.account.updateMany({ where, data })
      // Deleted while the CLI was running, or superseded by a newer auth check/login.
      if (count === 0 || quota === null) return
      await tx.accountQuotaSnapshot.createMany({
        data: quota.windows.map(({ key, utilizationPct, resetAt }) => ({
          accountId,
          windowKey: key,
          utilizationPct,
          resetAt: resetAt === null ? null : dayjs(resetAt).toDate(),
          capturedAt: now
        }))
      })
    })
  }
}

export const probeAccountQuota = async (
  account: HarnessAccount,
  { store = prismaProbeStore, signal }: { store?: ProbeStore; signal?: AbortSignal } = {}
): Promise<AccountProbe> => {
  const startedAtMs = Date.now()
  const probe = await getCliProvider(account.vendor).probe(account, signal)
  // Cut short by a shutdown, so whatever it says is about that.
  if (signal?.aborted !== true) await store.save(account.id, probe, startedAtMs)
  return probe
}

// ------------------------------------------------------------ collecting

export interface QuotaCollector {
  /** Resolves once no probe is running any more. */
  stop: () => Promise<void>
}

export type CollectorScheduler = (fn: () => void, ms: number) => () => void

const defaultCollectorScheduler: CollectorScheduler = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  timer.unref()
  return () => clearTimeout(timer)
}

export const startQuotaCollector = (
  intervalMs: number = DEFAULT_INTERVAL_MS,
  store: ProbeStore = prismaProbeStore,
  schedule: CollectorScheduler = defaultCollectorScheduler
): QuotaCollector => {
  const shutdown = new AbortController()
  const { signal } = shutdown

  const probeOne = async (account: HarnessAccount): Promise<void> => {
    // Not an account to warn about every few minutes: it is off on purpose.
    if (signal.aborted || vendorRefusal(account.vendor) !== null) return
    try {
      const { auth } = await probeAccountQuota(account, { store, signal })
      if (auth.state === 'unknown' && !signal.aborted) {
        logger.warn({ accountId: account.id, reason: auth.reason }, 'could not check a CLI account')
      }
    } catch (err) {
      logger.warn({ err, accountId: account.id }, 'could not check a CLI account')
    }
  }

  const collect = async (): Promise<void> => {
    try {
      // One at a time: a check starts a whole CLI, and nothing waits for it.
      for (const account of await store.listAccounts()) await probeOne(account)
    } catch (err) {
      logger.warn({ err }, 'could not list the CLI accounts to check')
    }
  }

  const state: { running: Promise<void>; cancelTimer: (() => void) | undefined } = {
    running: Promise.resolve(),
    cancelTimer: undefined
  }
  // The next round is timed from the end of this one, so they never overlap.
  const round = (): void => {
    state.running = collect().then(() => {
      if (signal.aborted) return
      state.cancelTimer = schedule(round, intervalMs)
    })
  }
  round()

  return {
    stop: async () => {
      shutdown.abort()
      state.cancelTimer?.()
      state.cancelTimer = undefined
      await state.running
    }
  }
}
