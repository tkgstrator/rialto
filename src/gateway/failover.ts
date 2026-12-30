/**
 * Asking one account after another until one answers.
 *
 * Nothing here waits: an account that fails is rested and the next one asked,
 * until one answers or none is left.
 */
import type { AccountPool } from '@/core/account-pool'
import { type CanonicalUsage, GatewayError, NotDispatchedError, QueueSaturatedError, totalTokens } from '@/core/ir'
import type { Account, Vendor } from '@/generated/prisma/client'
import { logger } from '@/logger'
import type { GatewayDeps } from './router'
import {
  ABANDONED,
  type Attempt,
  type Call,
  failureOf,
  type Outcome,
  type Recorder,
  type Target,
  ZERO_USAGE
} from './router-helpers'
import { BilledError, type FailureVerdict, judgeFailure, toUpstreamError } from './sdk'

/**
 * Applies a failure to the account and returns the failover verdict.
 * The pool updates its memory at once and saves in the background, so there
 * is nothing to wait for.
 */
export const applyFailure = (
  pool: AccountPool,
  account: Account,
  error: unknown,
  attemptStartedAtMs: number
): FailureVerdict => {
  const verdict = judgeFailure(error)
  if (verdict.action === 'stop' || verdict.action === 'abandon') return verdict
  if (verdict.action === 'cooldown') pool.markAccountCooldown(account.id, verdict)
  if (verdict.action === 'invalid') pool.markAccountInvalid(account.id, verdict.reason, { attemptStartedAtMs })
  logger.warn({ accountId: account.id, vendor: account.vendor, verdict }, 'account failed, trying the next')
  return verdict
}

/** What a failed attempt cost, as far as the upstream said. */
export const billedUsageOf = (error: unknown): CanonicalUsage | undefined =>
  error instanceof BilledError && totalTokens(error.usage) > 0 ? error.usage : undefined

export interface Answer<T> {
  value: T
  attempt: Attempt
}

interface Failure {
  error: GatewayError
  attempt: Attempt
  /** How to log it, when the upstream charged for it. */
  billed: Outcome | null
  /** False when the request never got as far as the upstream. */
  isDispatched: boolean
}

interface Search<T> {
  deps: GatewayDeps
  call: Call
  record: Recorder
  failures: Failure[]
  run: (target: Target, account: Account) => Promise<T>
}

/** Not logged yet: whether it was the last attempt is only known later. */
const noteFailure = <T>({ call, failures }: Search<T>, thrown: unknown, attempt: Attempt): void => {
  const error = toUpstreamError(thrown)
  const usage = billedUsageOf(error)
  const outcome = call.signal.aborted ? ABANDONED : failureOf(error)
  const isDispatched = !(thrown instanceof NotDispatchedError || thrown instanceof QueueSaturatedError)
  const isEstimated = error instanceof BilledError && error.isEstimated
  const billed = usage === undefined ? null : { ...outcome, usage, isEstimated }
  failures.push({ error, attempt, billed, isDispatched })
}

/**
 * Logs the failure that another attempt is about to follow, if it cost
 * something: a log entry of its own, for the account it was spent on. The
 * others are only worth an entry when they are the last.
 */
const recordSuperseded = <T>({ record, failures }: Search<T>): void => {
  const last = failures.at(-1)
  if (last !== undefined && last.billed !== null) record(last.attempt, last.billed, false)
}

type TargetStep<T> =
  | { kind: 'answered'; answer: Answer<T> }
  /** `isSaturated`: this target's own queue was full, not an earlier one's. */
  | { kind: 'next_target'; isSaturated: boolean }
  | { kind: 'stop' }

/** What a failure means for the rest of the search; null to ask the next account. */
const stepAfter = <T>({ deps, call }: Search<T>, error: unknown, attempt: Attempt, account: Account) => {
  if (call.signal.aborted) return { kind: 'stop' } as const
  const { action } = applyFailure(deps.pool, account, error, attempt.startedAtMs)
  if (action === 'stop' || action === 'abandon') return { kind: 'stop' } as const
  if (action !== 'skip_target') return null
  return { kind: 'next_target', isSaturated: error instanceof QueueSaturatedError } as const
}

const tryTarget = async <T>(search: Search<T>, target: Target): Promise<TargetStep<T>> => {
  const { deps, call, failures, run } = search
  const { pool, now } = deps
  const exclude = new Set<string>()
  // Asked again after each failure, since another request may have rested
  // an account in the meantime. Ends because `exclude` only grows.
  for (;;) {
    const usable = await pool.selectAccountsForVendor(target.vendor, { accountId: target.accountId, exclude })
    const account = usable.find(({ id }) => !exclude.has(id))
    if (account === undefined) return { kind: 'next_target', isSaturated: false }
    exclude.add(account.id)
    recordSuperseded(search)
    const attempt: Attempt = { target, account, failoverCount: failures.length, startedAtMs: now() }
    try {
      if (call.signal.aborted) throw new NotDispatchedError()
      return { kind: 'answered', answer: { value: await run(target, account), attempt } }
    } catch (error) {
      noteFailure(search, error, attempt)
      const step = stepAfter(search, error, attempt, account)
      if (step !== null) return step
    }
  }
}

/** Logs how the search ended, and returns what the client is told. */
const concludeFailure = <T>({ deps, call, record, failures }: Search<T>, targets: Target[]): GatewayError => {
  const last = failures.at(-1)
  if (last === undefined) {
    const error = new GatewayError('no_account_available', 'No upstream account can serve this model right now.')
    const [target] = targets
    if (target !== undefined) {
      record({ target, account: null, failoverCount: 0, startedAtMs: deps.now() }, failureOf(error))
    }
    return error
  }
  if (last.billed !== null) {
    record(last.attempt, last.billed)
    return last.error
  }
  // An upstream that had the request when the client left bills for it.
  const spent = last.isDispatched ? call.estimateInput() : ZERO_USAGE
  record(last.attempt, call.signal.aborted ? { ...ABANDONED, usage: spent } : failureOf(last.error))
  return last.error
}

export const answerWithFailover = async <T>(
  deps: GatewayDeps,
  call: Call,
  targets: Target[],
  record: Recorder,
  run: (target: Target, account: Account) => Promise<T>
): Promise<Answer<T>> => {
  const search: Search<T> = { deps, call, record, failures: [], run }
  // The queue is the vendor's, so its other targets would only wait again.
  const saturated = new Set<Vendor>()
  for (const target of targets) {
    if (saturated.has(target.vendor)) continue
    const step = await tryTarget(search, target)
    if (step.kind === 'answered') return step.answer
    if (step.kind === 'stop') break
    if (step.isSaturated) saturated.add(target.vendor)
  }
  throw concludeFailure(search, targets)
}
