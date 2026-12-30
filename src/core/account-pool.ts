/**
 * Which account serves a request, and which are resting.
 *
 * Postgres holds the accounts; memory holds what was learned in the last
 * moments. A cooldown is written to memory before anything is awaited, so a
 * request arriving in the same tick already skips the account, and then
 * saved so that a restart does not send traffic back to an exhausted one.
 */
import { z } from 'zod'
import { getPrismaClient } from '@/db/client'
import type { Account, Vendor } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { pendingWrites } from './pending-writes'

export { type AccountErrorInfo, classifyAccountError, isRetryableError } from './account-errors'

/** The shape of Account.quotaJson. */
export const AccountQuotaSchema = z.object({
  windows: z.array(
    z.object({
      /** The vendor's window, e.g. "5h" or "7d". */
      key: z.string().nonempty(),
      utilizationPct: z.number().nonnegative(),
      resetAt: z.iso.datetime({ offset: true }).nullable()
    })
  )
})

export type AccountQuota = z.infer<typeof AccountQuotaSchema>

const BASE_COOLDOWN_MS = 30_000
// A single upstream 5xx blip shouldn't lock out a single-account pool for 30s.
const TRANSIENT_5XX_COOLDOWN_MS = 5_000
// `retry-after: 0` still means the account just refused a request.
const MIN_COOLDOWN_MS = 1_000
const MAX_BACKOFF_MS = 15 * 60_000
// Longer than any quota window in use (7 days). Guards against a nonsense
// retry-after parking an account for good.
const MAX_COOLDOWN_MS = 8 * 24 * 60 * 60_000
const MAX_REASON_CHARS = 500
const TRANSIENT_5XX_REASON =
  /(?:^|\b(?:http|status|code|error)[:\s]+)5\d\d\b|\b50[0234]\b|\b529\b|internal server error|bad gateway|service unavailable|gateway timeout|server[_\s]error|overloaded/i

interface CooldownRecord {
  cooldownUntil: Date | null
  cooldownReason: string | null
  consecutiveFailures: number
}

interface InvalidRecord {
  authError: string
  authCheckedAt: Date
  /** Only invalidate when stored authCheckedAt is null or older than this time. */
  ifUncheckedSince?: Date
}

interface LiveRecord {
  authCheckedAt: Date
  /** Only mark live when stored authCheckedAt is null or older than this time. */
  ifUncheckedSince?: Date
}

export interface AccountStore {
  listEnabled: (vendor: Vendor) => Promise<Account[]>
  saveCooldown: (accountId: string, record: CooldownRecord) => Promise<void>
  saveInvalid: (accountId: string, record: InvalidRecord) => Promise<void>
  saveLive?: (accountId: string, record: LiveRecord) => Promise<void>
}

export interface SelectOptions {
  /** Only this account: a ModelRouteTarget pinned to it. */
  accountId?: string | null
  /** Accounts this request has already tried. */
  exclude?: ReadonlySet<string>
}

export interface CooldownOptions {
  reason: string
  /** What the upstream asked for. Without it, an exponential back-off. */
  retryAfterMs?: number
}

export interface InvalidOptions {
  /** When the failing attempt began; guards against invalidating rotated credentials. */
  attemptStartedAtMs?: number
}

export interface AccountPool {
  /** Usable accounts of a vendor, best first. */
  selectAccountsForVendor: (vendor: Vendor, options?: SelectOptions) => Promise<Account[]>
  markAccountCooldown: (accountId: string, options: CooldownOptions) => Promise<void>
  /** The credential was refused. Lifted by a newer `authCheckedAt` in the database. */
  markAccountInvalid: (accountId: string, authError: string, options?: InvalidOptions) => Promise<void>
  /**
   * Call on success, or when an operator resets the account.
   *
   * On success pass when the attempt started: a long stream can finish after
   * another request has hit the limit, and must not cancel that cooldown.
   */
  clearAccountCooldown: (accountId: string, options?: { attemptStartedAtMs?: number }) => Promise<void>
  /** Removes a deleted account from in-memory state once pending writes settle. */
  evictAccount: (accountId: string) => void
}

interface AccountState {
  cooldownUntilMs: number
  cooldownReason: string | null
  cooldownSetAtMs: number
  consecutiveFailures: number
  invalidSinceMs: number | null
  authResetAtMs: number | null
  knownAuthCheckedAtMs: number | null
  liveMarkedAtMs: number | null
  authStatus: Account['authStatus'] | undefined
  /** Writes for one account run in order, so the last state is what is kept. */
  writes: Promise<void>
}

/** Highest utilization across the windows still running; 0 when unknown. */
const utilizationOf = (account: Account, nowMs: number): number => {
  const parsed = AccountQuotaSchema.safeParse(account.quotaJson)
  if (!parsed.success) return 0
  return parsed.data.windows
    .filter((window) => window.resetAt === null || dayjs(window.resetAt).valueOf() > nowMs)
    .reduce((highest, window) => Math.max(highest, window.utilizationPct), 0)
}

/**
 * Accounts with quota left come before exhausted ones whatever their
 * priority. An exhausted account is kept as a last resort, not dropped: the
 * reading can be stale, and only the upstream knows for certain.
 */
const orderAccounts = (accounts: Account[], nowMs: number): Account[] =>
  accounts
    .map((account) => ({ account, utilization: utilizationOf(account, nowMs) }))
    .sort((a, b) => {
      const byExhausted = Number(a.utilization >= 100) - Number(b.utilization >= 100)
      if (byExhausted !== 0) return byExhausted
      if (a.account.priority !== b.account.priority) return a.account.priority - b.account.priority
      if (a.utilization !== b.utilization) return a.utilization - b.utilization
      return a.account.name.localeCompare(b.account.name)
    })
    .map(({ account }) => account)

const isInvalid = (account: Account, state: AccountState | undefined): boolean => {
  if (account.authStatus === 'invalid') return true
  if (state === undefined || state.invalidSinceMs === null) return false
  // The database has not caught up yet, unless it was checked again since.
  return account.authCheckedAt === null || account.authCheckedAt.getTime() < state.invalidSinceMs
}

const isCooling = (account: Account, state: AccountState | undefined, nowMs: number): boolean =>
  (account.cooldownUntil !== null && account.cooldownUntil.getTime() > nowMs) ||
  (state !== undefined && state.cooldownUntilMs > nowMs)

export const createAccountPool = (store: AccountStore, now: () => number = () => dayjs().valueOf()): AccountPool => {
  const states = new Map<string, AccountState>()

  const stateOf = (accountId: string, consecutiveFailures = 0): AccountState => {
    const existing = states.get(accountId)
    if (existing !== undefined) return existing
    const created: AccountState = {
      cooldownUntilMs: 0,
      cooldownReason: null,
      cooldownSetAtMs: 0,
      consecutiveFailures,
      invalidSinceMs: null,
      authResetAtMs: null,
      knownAuthCheckedAtMs: null,
      liveMarkedAtMs: null,
      authStatus: undefined,
      writes: Promise.resolve()
    }
    states.set(accountId, created)
    return created
  }

  // A failed write is logged, not thrown: memory already has the state, and
  // failing here would turn a working failover into a failed request.
  const enqueue = (accountId: string, state: AccountState, write: () => Promise<void>): Promise<void> => {
    state.writes = state.writes.then(write).catch((err: unknown) => {
      logger.error({ err, accountId }, 'could not save account state; it holds until the next restart')
    })
    pendingWrites.track(state.writes)
    return state.writes
  }

  // Reads the state when it runs, so of several queued writes the last one
  // stores the latest state.
  const saveCooldown = (accountId: string, state: AccountState): Promise<void> =>
    enqueue(accountId, state, () =>
      store.saveCooldown(accountId, {
        cooldownUntil: state.cooldownUntilMs === 0 ? null : dayjs(state.cooldownUntilMs).toDate(),
        cooldownReason: state.cooldownReason,
        consecutiveFailures: state.consecutiveFailures
      })
    )

  const syncObserved = (account: Account): AccountState => {
    const state = stateOf(account.id, account.consecutiveFailures)
    const checkedAtMs = account.authCheckedAt === null ? null : account.authCheckedAt.getTime()
    if (checkedAtMs !== null) {
      state.knownAuthCheckedAtMs =
        state.knownAuthCheckedAtMs === null ? checkedAtMs : Math.max(state.knownAuthCheckedAtMs, checkedAtMs)
    }
    if (state.authStatus === undefined) {
      state.authStatus = account.authStatus
    } else if (checkedAtMs !== null && (state.liveMarkedAtMs === null || checkedAtMs > state.liveMarkedAtMs)) {
      state.authStatus = account.authStatus
    }
    return state
  }

  const canMarkLive = (state: AccountState, attemptStartedAtMs: number): boolean =>
    store.saveLive !== undefined &&
    (state.authStatus === 'unknown' || state.authStatus === undefined) &&
    (state.authResetAtMs === null || state.authResetAtMs < attemptStartedAtMs) &&
    (state.knownAuthCheckedAtMs === null || state.knownAuthCheckedAtMs < attemptStartedAtMs)

  const clearCooldownState = (accountId: string, state: AccountState): Promise<void> => {
    state.cooldownUntilMs = 0
    state.cooldownReason = null
    state.consecutiveFailures = 0
    return saveCooldown(accountId, state)
  }

  return {
    selectAccountsForVendor: async (vendor, options = {}) => {
      const { accountId: pinned, exclude } = options
      const accounts = await store.listEnabled(vendor)
      const nowMs = now()
      // After a restart the back-off continues from the saved count.
      for (const account of accounts) syncObserved(account)
      const usable = accounts.filter((account) => {
        if (pinned !== undefined && pinned !== null && account.id !== pinned) return false
        if (exclude?.has(account.id) === true) return false
        const state = states.get(account.id)
        return !isInvalid(account, state) && !isCooling(account, state, nowMs)
      })
      return orderAccounts(usable, nowMs)
    },

    markAccountCooldown: (accountId, { reason, retryAfterMs }) => {
      const state = stateOf(accountId)
      const nowMs = now()
      // Requests in flight together fail together. They are one failure, so
      // only the first of them lengthens the back-off.
      if (state.cooldownUntilMs <= nowMs) state.consecutiveFailures += 1
      const isIsolatedTransient5xx =
        state.consecutiveFailures === 1 && retryAfterMs === undefined && TRANSIENT_5XX_REASON.test(reason)
      const backoff = isIsolatedTransient5xx
        ? TRANSIENT_5XX_COOLDOWN_MS
        : Math.min(MAX_BACKOFF_MS, BASE_COOLDOWN_MS * 2 ** (state.consecutiveFailures - 1))
      const requested = retryAfterMs === undefined ? backoff : retryAfterMs
      const duration = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, requested))
      state.cooldownUntilMs = Math.max(state.cooldownUntilMs, nowMs + duration)
      state.cooldownReason = reason.slice(0, MAX_REASON_CHARS)
      state.cooldownSetAtMs = nowMs
      return saveCooldown(accountId, state)
    },

    markAccountInvalid: (accountId, authError, options = {}) => {
      const state = stateOf(accountId)
      const nowMs = now()
      const { attemptStartedAtMs } = options
      if (attemptStartedAtMs !== undefined) {
        if (state.authResetAtMs !== null && state.authResetAtMs >= attemptStartedAtMs) return Promise.resolve()
        if (state.knownAuthCheckedAtMs !== null && state.knownAuthCheckedAtMs >= attemptStartedAtMs) {
          return Promise.resolve()
        }
      }
      const guardAtMs = attemptStartedAtMs === undefined ? nowMs : attemptStartedAtMs
      state.invalidSinceMs = state.invalidSinceMs === null ? guardAtMs : Math.max(state.invalidSinceMs, guardAtMs)
      state.authStatus = 'invalid'
      return enqueue(accountId, state, () =>
        store.saveInvalid(accountId, {
          authError: authError.slice(0, MAX_REASON_CHARS),
          authCheckedAt: dayjs(nowMs).toDate(),
          ...(attemptStartedAtMs === undefined ? {} : { ifUncheckedSince: dayjs(attemptStartedAtMs).toDate() })
        })
      )
    },

    clearAccountCooldown: async (accountId, options = {}) => {
      const state = stateOf(accountId)
      const nowMs = now()
      const { attemptStartedAtMs } = options
      if (attemptStartedAtMs === undefined) {
        state.invalidSinceMs = null
        state.authResetAtMs = state.authResetAtMs === null ? nowMs : Math.max(state.authResetAtMs, nowMs)
        state.authStatus = undefined
        await clearCooldownState(accountId, state)
        return
      }
      const shouldClearCooldown =
        state.cooldownSetAtMs < attemptStartedAtMs && (state.consecutiveFailures > 0 || state.cooldownUntilMs > 0)
      const shouldMarkLive = canMarkLive(state, attemptStartedAtMs)
      if (!shouldClearCooldown && !shouldMarkLive) return
      if (shouldClearCooldown) void clearCooldownState(accountId, state)
      if (shouldMarkLive && store.saveLive !== undefined) {
        const saveLive = store.saveLive
        state.authStatus = 'live'
        state.liveMarkedAtMs = nowMs
        void enqueue(accountId, state, () =>
          saveLive(accountId, {
            authCheckedAt: dayjs(nowMs).toDate(),
            ifUncheckedSince: dayjs(attemptStartedAtMs).toDate()
          })
        )
      }
      await state.writes
    },

    evictAccount: (accountId) => {
      const state = states.get(accountId)
      if (state === undefined) return
      void state.writes.finally(() => {
        if (states.get(accountId) === state) states.delete(accountId)
      })
    }
  }
}

// updateMany: an account deleted while its request was running is not an error.
const prismaAccountStore: AccountStore = {
  listEnabled: (vendor) => getPrismaClient().account.findMany({ where: { vendor, enabled: true } }),
  saveCooldown: async (id, record) => {
    await getPrismaClient().account.updateMany({ where: { id }, data: record })
  },
  saveInvalid: async (id, { authError, authCheckedAt, ifUncheckedSince }) => {
    await getPrismaClient().account.updateMany({
      where: {
        id,
        ...(ifUncheckedSince === undefined
          ? {}
          : { OR: [{ authCheckedAt: null }, { authCheckedAt: { lt: ifUncheckedSince } }] })
      },
      data: { authError, authCheckedAt, authStatus: 'invalid' }
    })
  },
  saveLive: async (id, { authCheckedAt, ifUncheckedSince }) => {
    await getPrismaClient().account.updateMany({
      where: {
        id,
        authStatus: 'unknown',
        ...(ifUncheckedSince === undefined
          ? {}
          : { OR: [{ authCheckedAt: null }, { authCheckedAt: { lt: ifUncheckedSince } }] })
      },
      data: { authStatus: 'live', authError: null, authCheckedAt }
    })
  }
}

/** The process-wide pool. */
export const accountPool: AccountPool = createAccountPool(prismaAccountStore)
export const { selectAccountsForVendor, markAccountCooldown, markAccountInvalid, clearAccountCooldown, evictAccount } =
  accountPool
