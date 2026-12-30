/**
 * Route planning, target filtering, and request-log recording for the router.
 */
import type { ClientToken } from '@/core/auth'
import { readEnv } from '@/core/env'
import {
  type CanonicalChatRequest,
  type CanonicalUsage,
  GatewayError,
  type InboundSurfaceId,
  totalTokens
} from '@/core/ir'
import { bareModelName } from '@/core/model-name'
import { pendingWrites } from '@/core/pending-writes'
import type { RateLimiter } from '@/core/rate-limit'
import { isApiKeyVendor, VENDORS } from '@/core/vendors'
import type { Account, Modality, ModelRoute, ModelRouteTarget, Prisma, Vendor } from '@/generated/prisma/client'
import { logger } from '@/logger'
import { outputRefusal } from './harnesses/contract'
import { vendorRefusal } from './harnesses/vendor-gate'
import { IMAGE_VENDORS, requestRefusal } from './sdk'

export type RouteWithTargets = ModelRoute & { targets: ModelRouteTarget[] }
export type RequestLogEntry = Prisma.RequestLogCreateManyInput

export interface GatewayStore {
  findRoute: (modelName: string) => Promise<RouteWithTargets | null>
  listEnabledRoutes: () => Promise<ModelRoute[]>
  saveLog: (entry: RequestLogEntry) => Promise<void>
}

export type Target = Pick<ModelRouteTarget, 'vendor' | 'accountId' | 'upstreamModel'>

export interface Plan {
  /** null when the client named a vendor and no route covers the model. */
  route: ModelRoute | null
  targets: Target[]
}

const enabledTargets = (route: RouteWithTargets): Target[] =>
  route.targets.filter(({ enabled }) => enabled).sort((a, b) => a.priority - b.priority)

const noSuchModel = (model: string): GatewayError =>
  new GatewayError('model_not_found', `The model ${model} does not exist or is not enabled.`)

// The name ends up in a URL path or on a CLI's command line. So it starts
// like a name rather than an option, and holds nothing that could end the
// path segment or climb out of it.
const MODEL_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@+-]*)*$/
const MAX_MODEL_CHARS = 200

const isModelIdentifier = (name: string): boolean =>
  name.length <= MAX_MODEL_CHARS && MODEL_IDENTIFIER.test(name) && !name.includes('..')

// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

const invalidModel = (): GatewayError =>
  new GatewayError('invalid_request', 'model: this is not a valid model identifier.')

/** The bare name, once it is known to be safe to look up. */
export const canonicalModelName = (model: string): string => {
  const canonical = bareModelName(model)
  // Postgres refuses some of these with an error of its own.
  if (CONTROL.test(canonical)) throw invalidModel()
  return canonical
}

/**
 * Whether `vendor/model` may name a model no route covers. Off by default:
 * the routes are the operator's list of what clients can spend money on.
 */
const allowsPassthrough = (): boolean => readEnv('RIALTO_ALLOW_PASSTHROUGH') === 'true'

export const planFor = async (store: GatewayStore, model: string): Promise<Plan> => {
  const canonical = canonicalModelName(model)
  // The full name first: names of routes may contain a slash themselves.
  const exact = await store.findRoute(canonical)
  if (exact !== null) {
    if (!exact.enabled) throw noSuchModel(model)
    return { route: exact, targets: enabledTargets(exact) }
  }
  // After the lookup, because operators may name their routes freely.
  if (!isModelIdentifier(canonical)) throw invalidModel()
  const vendor = VENDORS.find((name) => canonical.startsWith(`${name}/`))
  if (vendor === undefined) throw noSuchModel(model)
  const bare = canonical.slice(vendor.length + 1)
  const route = await store.findRoute(bare)
  if (route === null) {
    if (!allowsPassthrough()) throw noSuchModel(model)
    return { route, targets: [{ vendor, accountId: null, upstreamModel: bare }] }
  }
  // A disabled route stays disabled under its longer name.
  if (!route.enabled) throw noSuchModel(model)
  return { route, targets: enabledTargets(route).filter((target) => target.vendor === vendor) }
}

const hasTools = (request: CanonicalChatRequest): boolean => request.tools !== undefined && request.tools.length > 0

const hasMultimodalOrToolHistory = (request: CanonicalChatRequest): boolean =>
  request.messages.some((message) => {
    if (message.role === 'tool') return true
    if (typeof message.content === 'string') return false
    return message.content.some(
      (part) => part.type === 'file' || part.type === 'tool-call' || part.type === 'tool-result'
    )
  })

const imageChatTargets = (route: ModelRoute, targets: Target[], request: CanonicalChatRequest): Target[] => {
  if (request.surface !== 'gemini-generate') {
    throw new GatewayError('invalid_request', 'This model generates images; call /v1/images/generations.')
  }
  const geminiOnly = targets.filter(
    ({ vendor, upstreamModel }) => vendor === 'gemini' && !upstreamModel.startsWith('imagen-')
  )
  if (geminiOnly.length === 0 && targets.length > 0) {
    throw new GatewayError(
      'invalid_request',
      'This image model cannot be called through generateContent; call /v1/images/generations.'
    )
  }
  if (hasTools(request) && !route.supportsTools) {
    throw new GatewayError('invalid_request', 'This model does not support tools.')
  }
  return geminiOnly
}

const cliRefusal = (request: CanonicalChatRequest): string | null => {
  if (hasTools(request)) {
    return 'Tools are not supported on CLI harness targets; configure an API key target for this model.'
  }
  if (hasMultimodalOrToolHistory(request)) {
    return 'Multimodal inputs and tool history are not supported on CLI harness targets; configure an API key target for this model.'
  }
  return outputRefusal(request)
}

/** Why a vendor cannot answer the request the way it asks; null when it can. */
const refusalOf = (request: CanonicalChatRequest, vendor: Vendor): string | null => {
  if (isApiKeyVendor(vendor)) return requestRefusal(request, vendor)
  const disabled = vendorRefusal(vendor)
  return disabled === null ? cliRefusal(request) : disabled
}

/**
 * The targets able to do all the request asks for. Left out rather than tried,
 * so that a mixed route goes straight to one that can; when there is none, the
 * client is told why instead of getting an answer that ignores its terms.
 */
const capableTargets = (targets: Target[], request: CanonicalChatRequest): Target[] => {
  const judged = targets.map((target) => ({ target, refusal: refusalOf(request, target.vendor) }))
  const capable = judged.filter(({ refusal }) => refusal === null).map(({ target }) => target)
  if (capable.length > 0) return capable
  // What a CLI says is to add an API key target; one that is there says more.
  const ofApiKey = judged.find(({ target }) => isApiKeyVendor(target.vendor))
  const told = ofApiKey === undefined ? judged.at(0) : ofApiKey
  if (told === undefined || told.refusal === null) return []
  throw new GatewayError('invalid_request', told.refusal)
}

export const chatTargets = ({ route, targets }: Plan, request: CanonicalChatRequest, hasCli: boolean): Target[] => {
  // Gemini's own clients make images through generateContent, which only
  // Gemini chat/image models (never OpenAI image models or Imagen) can serve.
  if (route?.modality === 'image') return imageChatTargets(route, targets, request)
  const capable = capableTargets(targets, request)
  if (hasTools(request) && route?.supportsTools === false) {
    throw new GatewayError('invalid_request', 'This model does not support tools.')
  }
  return capable.filter(({ vendor }) => hasCli || isApiKeyVendor(vendor))
}

export const imageTargets = ({ route, targets }: Plan): Target[] => {
  const usable = targets.filter(({ vendor }) => IMAGE_VENDORS.some((known) => known === vendor))
  if (route?.modality === 'chat' || (usable.length === 0 && targets.length > 0)) {
    throw new GatewayError('invalid_request', 'This model does not generate images.')
  }
  return usable
}

// ------------------------------------------------------------- usage & log

export const ZERO_USAGE: CanonicalUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0
}

export const addUsage = (a: CanonicalUsage, b: CanonicalUsage): CanonicalUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  reasoningTokens: a.reasoningTokens + b.reasoningTokens
})

export interface Call {
  token: Pick<ClientToken, 'id'>
  signal: AbortSignal
  model: string
  surface: InboundSurfaceId
  modality: Modality
  startedAtMs: number
  /** What the request costs even if nobody waits for the answer. */
  estimateInput: () => CanonicalUsage
}

/** Who answered, or was the last to refuse. */
export interface Attempt {
  target: Target
  account: Account | null
  failoverCount: number
  startedAtMs: number
}

export interface Outcome {
  status: number
  errorCode: string | null
  usage?: CanonicalUsage
  /** The vendor did not say, or not all of it, so some of `usage` is a guess. */
  isEstimated?: boolean
}

/** The client hung up. nginx's status for it; there is no standard one. */
export const ABANDONED: Outcome = { status: 499, errorCode: null }

export const failureOf = ({ status, code }: GatewayError): Outcome => ({ status, errorCode: code })

// The vendors' usual rates relative to uncached input. Routes only store
// one input price, and charging cached tokens in full would overstate a
// long coding session several times over.
const CACHE_READ_RATE = 0.1
const CACHE_WRITE_RATE = 1.25

const costOf = (route: ModelRoute | null, usage: CanonicalUsage): number | null => {
  if (route === null || route.inputPer1M === null || route.outputPer1M === null) return null
  const input = usage.inputTokens + usage.cacheReadTokens * CACHE_READ_RATE + usage.cacheWriteTokens * CACHE_WRITE_RATE
  return (input * route.inputPer1M + usage.outputTokens * route.outputPer1M) / 1_000_000
}

interface RecorderDeps {
  store: Pick<GatewayStore, 'saveLog'>
  limiter: Pick<RateLimiter, 'recordTokens'>
  now: () => number
}

/**
 * `isTerminal` is false for a billed attempt that another one follows. Each
 * request has exactly one terminal entry, by which requests are counted.
 */
export const createRecorder = ({ store, limiter, now }: RecorderDeps, call: Call, route: ModelRoute | null) => {
  return (
    { target, account, failoverCount }: Attempt,
    { status, errorCode, usage, isEstimated }: Outcome,
    isTerminal = true
  ): void => {
    // Text can be counted. What an image costs is the vendor's to say, and a
    // guess would look like a price.
    const isUnpriced = isEstimated === true && (call.modality === 'image' || route?.modality === 'image')
    if (usage !== undefined) limiter.recordTokens(call.token.id, totalTokens(usage))
    const entry: RequestLogEntry = {
      accessTokenId: call.token.id,
      accountId: account === null ? null : account.id,
      vendor: target.vendor,
      requestedModel: call.model,
      upstreamModel: target.upstreamModel,
      surface: call.surface,
      modality: call.modality,
      status,
      failoverCount,
      isTerminal,
      ...(usage !== undefined && {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        costUsd: isUnpriced ? null : costOf(route, usage)
      }),
      durationMs: now() - call.startedAtMs,
      errorCode
    }
    // Not awaited: an answer must not wait for, or fail on, its log line.
    // Tracked, so that a shutdown does wait for it.
    pendingWrites.track(
      store.saveLog(entry).catch((err: unknown) => {
        logger.error({ err, requestedModel: call.model }, 'could not save a request log entry')
      })
    )
  }
}

export type Recorder = ReturnType<typeof createRecorder>
