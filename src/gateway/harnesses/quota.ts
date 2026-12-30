/**
 * Asks each CLI whether its account is still signed in and how much of its
 * quota is used, and keeps the answers in Postgres.
 */
import { z } from 'zod'
import type { AccountQuota } from '@/core/account-pool'
import { CLI_VENDORS } from '@/core/vendors'
import { getPrismaClient } from '@/db/client'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { harnessError, parseJsonLine, redactDetail } from './events'
import { type HarnessCommandResult, prepareAccount, runHarnessCommand } from './runner'
import { type HarnessAccount, type HarnessVendor, harnessVendorOf } from './types'
import { vendorRefusal } from './vendor-gate'

const PROBE_TIMEOUT_MS = 30_000
const DEFAULT_INTERVAL_MS = 5 * 60_000

export type AuthCheck =
  /** The upstream accepted the credential just now. */
  | { state: 'live' }
  /** The CLI has a credential but did not try it. */
  | { state: 'present' }
  /** There is no usable credential. */
  | { state: 'invalid'; reason: string }
  /** The check itself failed, which says nothing about the account. */
  | { state: 'unknown'; reason: string }

export interface AccountProbe {
  auth: AuthCheck
  /** Null when the CLI does not report any. */
  quota: AccountQuota | null
}

// --------------------------------------------------------------- parsing

const AgyUsageSchema = z.object({
  status: z.literal('SUCCESS'),
  command: z.object({
    data: z.object({
      groups: z.array(
        z.object({
          buckets: z.array(
            z.object({
              id: z.string().nonempty(),
              remaining_fraction: z.number(),
              reset_time: z.iso.datetime({ offset: true }).optional()
            })
          )
        })
      )
    })
  })
})

const toPercent = (fraction: number): number => Math.round(Math.min(1, Math.max(0, fraction)) * 10_000) / 100

/** `agy usage --json`. The bucket ids ("gemini-5h", …) become window keys. */
export const parseAgyUsage = (stdout: string): AccountQuota | null => {
  const parsed = AgyUsageSchema.safeParse(parseJsonLine(stdout))
  if (!parsed.success) return null
  return {
    windows: parsed.data.command.data.groups
      .flatMap((group) => group.buckets)
      .map(({ id, remaining_fraction, reset_time }) => ({
        key: id,
        utilizationPct: toPercent(1 - remaining_fraction),
        resetAt: reset_time === undefined ? null : reset_time
      }))
  }
}

const ClaudeStatusSchema = z.object({ loggedIn: z.boolean() })

const failedCheck = ({ exitCode, stdout, stderr, startError }: HarnessCommandResult): AuthCheck => {
  const detail = startError === undefined ? `${stderr}\n${stdout}` : startError.message
  const reason = redactDetail(detail)
  // Only a clear "not signed in" counts: an account marked invalid waits for
  // an operator, so a network fault must not get it there.
  return startError === undefined &&
    exitCode !== null &&
    harnessError({ message: detail }).code === 'upstream_auth_failed'
    ? { state: 'invalid', reason }
    : { state: 'unknown', reason }
}

export const parseClaudeStatus = (result: HarnessCommandResult): AuthCheck => {
  const parsed = ClaudeStatusSchema.safeParse(parseJsonLine(result.stdout))
  if (!parsed.success) return failedCheck(result)
  return parsed.data.loggedIn ? { state: 'present' } : { state: 'invalid', reason: 'Claude Code is not signed in' }
}

// --------------------------------------------------------------- probing

type RunCommand = (args: string[]) => Promise<HarnessCommandResult>

const PROBES: Record<HarnessVendor, (run: RunCommand) => Promise<AccountProbe>> = {
  claude_cli: async (run) => ({ auth: parseClaudeStatus(await run(['auth', 'status', '--json'])), quota: null }),
  codex_cli: async (run) => {
    const result = await run(['login', 'status'])
    return { auth: result.exitCode === 0 ? { state: 'present' } : failedCheck(result), quota: null }
  },
  agy_cli: async (run) => {
    const status = await run(['--no-server', 'login', '--status'])
    if (status.exitCode !== 0) return { auth: failedCheck(status), quota: null }
    const usage = await run(['--no-server', 'usage', '--json'])
    const quota = parseAgyUsage(usage.stdout)
    // The quota comes from Google, so having it proves the sign-in works.
    return { auth: quota === null ? failedCheck(usage) : { state: 'live' }, quota }
  }
}

const runProbe = async (account: HarnessAccount, signal: AbortSignal | undefined): Promise<AccountProbe> => {
  const vendor = harnessVendorOf(account.vendor)
  const { env } = await prepareAccount(account)
  return PROBES[vendor]((args) => {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
    return runHarnessCommand({
      vendor,
      accountId: account.id,
      args,
      env,
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    })
  })
}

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
  const probe = await runProbe(account, signal)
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
