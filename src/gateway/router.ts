/**
 * From a model name to an answer.
 *
 * The name alone decides where a request may go: a ModelRoute lists its
 * targets in order, and each target's vendor has a pool of accounts. The
 * router works through both without waiting anywhere. An account that fails
 * is rested and the next one asked, until one answers or none is left.
 */
import { type AccountPool, accountPool } from '@/core/account-pool'
import type { ClientToken } from '@/core/auth'
import {
  type CanonicalChatRequest,
  type CanonicalChatResponse,
  type CanonicalImage,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalStreamEvent,
  type CanonicalUsage,
  GatewayError
} from '@/core/ir'
import { type RateLimiter, rateLimiter } from '@/core/rate-limit'
import { getPrismaClient } from '@/db/client'
import type { Account, ModelRoute } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import {
  ABANDONED,
  type Attempt,
  addUsage,
  type Call,
  chatTargets,
  createRecorder,
  failureOf,
  type GatewayStore,
  imageTargets,
  type Outcome,
  planFor,
  type Recorder,
  type RequestLogEntry,
  type RouteWithTargets,
  type Target,
  ZERO_USAGE
} from './router-helpers'
import {
  type ChatExecutor,
  executeSdkChat,
  executeSdkImage,
  type FailureVerdict,
  type ImageExecutor,
  isSdkVendor,
  isStream,
  judgeFailure,
  type OpenStream,
  openStream,
  PartialImageError,
  readStream,
  toUpstreamError
} from './sdk'

export type { GatewayStore, RequestLogEntry, RouteWithTargets }

// --------------------------------------------------------- dependencies

export interface GatewayDeps {
  store: GatewayStore
  pool: AccountPool
  limiter: Pick<RateLimiter, 'recordTokens'>
  chatExecutor: ChatExecutor
  imageExecutor: ImageExecutor
  /** Serves the CLI harness vendors. Without one, their targets are skipped. */
  cliExecutor?: ChatExecutor
  now: () => number
}

const prismaStore: GatewayStore = {
  findRoute: (modelName) =>
    getPrismaClient().modelRoute.findUnique({ where: { modelName }, include: { targets: true } }),
  listEnabledRoutes: () =>
    getPrismaClient().modelRoute.findMany({ where: { enabled: true }, orderBy: { modelName: 'asc' } }),
  saveLog: async (data) => {
    await getPrismaClient().requestLog.create({ data })
  }
}

// ------------------------------------------------------------ failover

/**
 * Applies a failure to the account and returns the failover verdict.
 * The pool updates its memory at once and saves in the background, so there
 * is nothing to wait for.
 */
const applyFailure = (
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

interface Answer<T> {
  value: T
  attempt: Attempt
}

type TargetStep<T> = { kind: 'answered'; answer: Answer<T> } | { kind: 'next_target' } | { kind: 'stop' }

const tryTarget = async <T>(
  { pool, now }: GatewayDeps,
  call: Call,
  target: Target,
  failures: { error: GatewayError; attempt: Attempt }[],
  run: (target: Target, account: Account) => Promise<T>
): Promise<TargetStep<T>> => {
  const exclude = new Set<string>()
  // Asked again after each failure, since another request may have rested
  // an account in the meantime. Ends because `exclude` only grows.
  for (;;) {
    const usable = await pool.selectAccountsForVendor(target.vendor, { accountId: target.accountId, exclude })
    const account = usable.find(({ id }) => !exclude.has(id))
    if (account === undefined) return { kind: 'next_target' }
    exclude.add(account.id)
    const attempt: Attempt = { target, account, failoverCount: failures.length, startedAtMs: now() }
    try {
      return { kind: 'answered', answer: { value: await run(target, account), attempt } }
    } catch (error) {
      failures.push({ error: toUpstreamError(error), attempt })
      if (call.signal.aborted) return { kind: 'stop' }
      const verdict = applyFailure(pool, account, error, attempt.startedAtMs)
      if (verdict.action === 'stop' || verdict.action === 'abandon') return { kind: 'stop' }
      if (verdict.action === 'skip_target') return { kind: 'next_target' }
    }
  }
}

const answerWithFailover = async <T>(
  deps: GatewayDeps,
  call: Call,
  targets: Target[],
  record: Recorder,
  run: (target: Target, account: Account) => Promise<T>
): Promise<Answer<T>> => {
  const failures: { error: GatewayError; attempt: Attempt }[] = []
  for (const target of targets) {
    const step = await tryTarget(deps, call, target, failures, run)
    if (step.kind === 'answered') return step.answer
    if (step.kind === 'stop') break
  }
  const last = failures.at(-1)
  if (last !== undefined) {
    record(last.attempt, call.signal.aborted ? ABANDONED : failureOf(last.error))
    throw last.error
  }
  const error = new GatewayError('no_account_available', 'No upstream account can serve this model right now.')
  const [target] = targets
  if (target !== undefined) {
    record({ target, account: null, failoverCount: 0, startedAtMs: deps.now() }, failureOf(error))
  }
  throw error
}

// ----------------------------------------------------------- streaming

/** Passes the stream on and records how it ended, whoever ended it. */
const followStream = (
  { pool }: GatewayDeps,
  { value: stream, attempt }: Answer<OpenStream>,
  account: Account,
  { record, signal }: { record: Recorder; signal: AbortSignal }
): AsyncGenerator<CanonicalStreamEvent> => {
  const state = { isRecorded: false }
  const settle = (outcome: Outcome): void => {
    if (state.isRecorded) return
    state.isRecorded = true
    record(attempt, outcome)
  }
  // Not left to the generator: closed before its first step, a generator
  // skips its `finally`.
  signal.addEventListener('abort', () => settle(ABANDONED), { once: true })
  return (async function* () {
    try {
      for await (const event of readStream(stream)) {
        if (event.type === 'finish') {
          settle({ status: 200, errorCode: null, usage: event.usage })
          pool.clearAccountCooldown(account.id, { attemptStartedAtMs: attempt.startedAtMs })
        }
        if (event.type === 'error' && !signal.aborted) {
          // The headers said 200 before this happened.
          settle({ status: 200, errorCode: event.error.code })
          applyFailure(pool, account, event.error, attempt.startedAtMs)
        }
        yield event
      }
    } finally {
      settle(ABANDONED)
    }
  })()
}

// -------------------------------------------------------------- router

export interface CallContext {
  token: Pick<ClientToken, 'id'>
  /** The client's connection. */
  signal: AbortSignal
}

export type ChatAnswer = {
  /** The upstream model that answered, under its bare name. */
  model: string
} & (
  | { type: 'response'; response: CanonicalChatResponse }
  /** Must be read to the end, or closed with return(). */
  | { type: 'stream'; events: AsyncGenerator<CanonicalStreamEvent> }
)

export interface GatewayRouter {
  chat: (request: CanonicalChatRequest, context: CallContext) => Promise<ChatAnswer>
  image: (request: CanonicalImageRequest, context: CallContext) => Promise<CanonicalImageResponse>
  listModels: () => Promise<ModelRoute[]>
  findRoute: (modelName: string) => Promise<ModelRoute | null>
}

export const createGatewayRouter = (overrides: Partial<GatewayDeps> = {}): GatewayRouter => {
  const deps: GatewayDeps = {
    store: prismaStore,
    pool: accountPool,
    limiter: rateLimiter,
    chatExecutor: executeSdkChat,
    imageExecutor: executeSdkImage,
    now: () => dayjs().valueOf(),
    ...overrides
  }
  const { store, pool, cliExecutor } = deps

  const send = (target: Target, account: Account, request: CanonicalChatRequest, signal: AbortSignal) => {
    const execute = isSdkVendor(target.vendor) ? deps.chatExecutor : cliExecutor
    if (execute === undefined) throw new GatewayError('not_implemented', 'CLI harness targets are not available.')
    return execute({ account, upstreamModel: target.upstreamModel, request, signal })
  }

  return {
    chat: async (request, { token, signal }) => {
      const { model, surface } = request
      const call: Call = { token, signal, model, surface, modality: 'chat', startedAtMs: deps.now() }
      const plan = await planFor(store, model)
      const targets = chatTargets(plan, request, cliExecutor !== undefined)
      const record = createRecorder(deps, call, plan.route)
      const { value, attempt } = await answerWithFailover(deps, call, targets, record, async (target, account) => {
        const result = await send(target, account, request, signal)
        return isStream(result) ? { account, stream: await openStream(result) } : { account, response: result }
      })
      const { upstreamModel } = attempt.target
      if (value.stream !== undefined) {
        const events = followStream(deps, { value: value.stream, attempt }, value.account, { record, signal })
        return { model: upstreamModel, type: 'stream', events }
      }
      pool.clearAccountCooldown(value.account.id, { attemptStartedAtMs: attempt.startedAtMs })
      record(attempt, { status: 200, errorCode: null, usage: value.response.usage })
      return { model: upstreamModel, type: 'response', response: value.response }
    },

    image: async (request, { token, signal }) => {
      const { model, surface } = request
      const call: Call = { token, signal, model, surface, modality: 'image', startedAtMs: deps.now() }
      const plan = await planFor(store, model)
      const targets = imageTargets(plan)
      const record = createRecorder(deps, call, plan.route)
      // Preserve completed images across partial batch failovers so already
      // billed work is not discarded or duplicated on the next account.
      const collected: { images: CanonicalImage[]; usage: CanonicalUsage } = { images: [], usage: ZERO_USAGE }
      const { value, attempt } = await answerWithFailover(deps, call, targets, record, async (target, account) => {
        const remaining = request.n - collected.images.length
        const batchRequest = remaining === request.n ? request : { ...request, n: remaining }
        try {
          const response = await deps.imageExecutor({
            account,
            upstreamModel: target.upstreamModel,
            request: batchRequest,
            signal
          })
          return {
            account,
            response:
              collected.images.length === 0
                ? response
                : {
                    ...response,
                    images: [...collected.images, ...response.images],
                    usage: addUsage(collected.usage, response.usage)
                  }
          }
        } catch (error) {
          if (error instanceof PartialImageError) {
            collected.images.push(...error.partial.images)
            collected.usage = addUsage(collected.usage, error.partial.usage)
          }
          throw error
        }
      })
      pool.clearAccountCooldown(value.account.id, { attemptStartedAtMs: attempt.startedAtMs })
      record(attempt, { status: 200, errorCode: null, usage: value.response.usage })
      return value.response
    },

    listModels: () => store.listEnabledRoutes(),
    findRoute: (modelName) => store.findRoute(modelName)
  }
}
