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
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalStreamEvent,
  GatewayError
} from '@/core/ir'
import { type RateLimiter, rateLimiter } from '@/core/rate-limit'
import { TARGET_ORDER_BY } from '@/core/target-order'
import { isApiKeyVendor } from '@/core/vendors'
import { getPrismaClient } from '@/db/client'
import type { Account, ModelRoute } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { answerWithFailover } from './failover'
import { followStream } from './follow-stream'
import {
  addUsage,
  type Call,
  chatTargets,
  createRecorder,
  type GatewayStore,
  imageTargets,
  planFor,
  type RequestLogEntry,
  type RouteWithTargets,
  type Target,
  ZERO_USAGE
} from './router-helpers'
import {
  BilledError,
  type ChatExecutor,
  executeSdkChat,
  executeSdkImage,
  type ImageExecutor,
  isFailedFinish,
  isStream,
  openStream,
  PartialImageError,
  type PartialImageResult
} from './sdk'
import { estimateImageInput, estimateInput, measureImages, measureResponse } from './usage-meter'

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
  /** The pauses between attempts to save a log entry. */
  saveRetryDelaysMs?: readonly number[]
  now: () => number
}

export const prismaGatewayStore: GatewayStore = {
  findRoute: (modelName) =>
    getPrismaClient().modelRoute.findUnique({
      where: { modelName },
      include: { targets: { orderBy: TARGET_ORDER_BY } }
    }),
  listEnabledRoutes: () =>
    getPrismaClient().modelRoute.findMany({ where: { enabled: true }, orderBy: { modelName: 'asc' } }),
  saveLog: async (data) => {
    // A retry finds the row there when only the answer to the first write was lost.
    await getPrismaClient().requestLog.createMany({ data, skipDuplicates: true })
  }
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

const addImages = (a: PartialImageResult, b: PartialImageResult): PartialImageResult => ({
  images: [...a.images, ...b.images],
  usage: addUsage(a.usage, b.usage),
  isUsageComplete: a.isUsageComplete && b.isUsageComplete
})

export const createGatewayRouter = (overrides: Partial<GatewayDeps> = {}): GatewayRouter => {
  const deps: GatewayDeps = {
    store: prismaGatewayStore,
    pool: accountPool,
    limiter: rateLimiter,
    chatExecutor: executeSdkChat,
    imageExecutor: executeSdkImage,
    now: () => dayjs().valueOf(),
    ...overrides
  }
  const { store, pool, cliExecutor } = deps

  const send = (target: Target, account: Account, request: CanonicalChatRequest, signal: AbortSignal) => {
    const execute = isApiKeyVendor(target.vendor) ? deps.chatExecutor : cliExecutor
    if (execute === undefined) throw new GatewayError('not_implemented', 'CLI harness targets are not available.')
    return execute({ account, upstreamModel: target.upstreamModel, request, signal })
  }

  return {
    chat: async (request, { token, signal }) => {
      const { model, surface } = request
      const call: Call = {
        token,
        signal,
        model,
        surface,
        modality: 'chat',
        startedAtMs: deps.now(),
        estimateInput: () => estimateInput(request)
      }
      const plan = await planFor(store, model)
      const targets = chatTargets(plan, request, cliExecutor !== undefined)
      const record = createRecorder(deps, call, plan.route)
      const { value, attempt } = await answerWithFailover(deps, call, targets, record, async (target, account) => {
        const result = await send(target, account, request, signal)
        if (isStream(result)) return { account, stream: await openStream(result) }
        if (isFailedFinish(result.finishReason.unified)) {
          const error = new GatewayError('upstream_error', 'The upstream broke off before the answer was complete.')
          throw new BilledError(error, result.usage)
        }
        return { account, response: result }
      })
      const { upstreamModel } = attempt.target
      if (value.stream !== undefined) {
        const events = followStream(deps, { value: value.stream, attempt }, value.account, {
          request,
          record,
          signal
        })
        return { model: upstreamModel, type: 'stream', events }
      }
      pool.clearAccountCooldown(value.account.id, { attemptStartedAtMs: attempt.startedAtMs })
      const measured = measureResponse(request, value.response)
      record(attempt, { status: 200, errorCode: null, ...measured })
      // The client is told the counts it is charged for, estimated or not.
      return { model: upstreamModel, type: 'response', response: { ...value.response, usage: measured.usage } }
    },

    image: async (request, { token, signal }) => {
      const { model, surface } = request
      const call: Call = {
        token,
        signal,
        model,
        surface,
        modality: 'image',
        startedAtMs: deps.now(),
        estimateInput: () => estimateImageInput(request)
      }
      const plan = await planFor(store, model)
      const targets = imageTargets(plan)
      const record = createRecorder(deps, call, plan.route)
      // Preserve completed images across partial batch failovers so already
      // billed work is not discarded or duplicated on the next account.
      const collected: { sum: PartialImageResult } = { sum: { images: [], usage: ZERO_USAGE, isUsageComplete: true } }
      const { value, attempt } = await answerWithFailover(deps, call, targets, record, async (target, account) => {
        const remaining = request.n - collected.sum.images.length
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
            // The client gets the sum; the log gets what this account spent.
            spent: measureImages(request, response),
            response: { ...response, ...addImages(collected.sum, response) }
          }
        } catch (error) {
          if (error instanceof PartialImageError) {
            collected.sum = addImages(collected.sum, error)
            const { usage, isEstimated } = measureImages(request, error)
            // Images were made, so there is a bill even if nobody showed it.
            if (error.images.length > 0) throw new BilledError(error, usage, isEstimated)
          }
          throw error
        }
      })
      pool.clearAccountCooldown(value.account.id, { attemptStartedAtMs: attempt.startedAtMs })
      record(attempt, { status: 200, errorCode: null, ...value.spent })
      return value.response
    },

    listModels: () => store.listEnabledRoutes(),
    findRoute: (modelName) => store.findRoute(modelName)
  }
}
