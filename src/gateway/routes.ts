/**
 * The inbound endpoints. Each reads one wire format, asks the router, and
 * writes the answer back in the same format; what a format looks like is
 * known to its transformer alone.
 *
 * To be mounted behind clientAuth, which sets `accessToken`.
 */
import { randomUUID } from 'node:crypto'
import { type Context, Hono } from 'hono'
import { type ClientAuthEnv, isModelAllowed } from '@/core/auth'
import { logServerError } from '@/core/error-log'
import { errorBody, toGatewayError } from '@/core/error-response'
import {
  type CanonicalChatRequest,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalStreamEvent,
  GatewayError
} from '@/core/ir'
import { pendingWrites } from '@/core/pending-writes'
import type { ModelRoute } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { type ChatAnswer, createGatewayRouter, type GatewayDeps, type GatewayRouter } from './router'
import { canonicalModelName } from './router-helpers'
import { DEFAULT_KEEP_ALIVE_MS, jsonArrayResponse, sseResponse, within } from './sse'
import {
  anthropicEncoder,
  type ChatEncoder,
  decodeAnthropicCountRequest,
  decodeAnthropicRequest,
  decodeGeminiRequest,
  decodeImageEditRequest,
  decodeImageGenerationRequest,
  decodeOpenAIChatRequest,
  decodeOpenAIResponsesRequest,
  type EncodeContext,
  encodeImageResponse,
  encodeImageStream,
  estimateTokens,
  geminiEncoder,
  openaiChatEncoder,
  openaiResponsesEncoder,
  type SseFrame
} from './transformers'

interface StreamTiming {
  /** How long a stream may be silent before a comment is sent. */
  keepAliveMs?: number
  /**
   * How long an SSE client waits for the first output before its answer is
   * begun without one. Until then a failure still has a status of its own.
   */
  graceMs?: number
}

export interface GatewayRouteDeps extends Partial<GatewayDeps>, StreamTiming {}

type ClientContext = Context<ClientAuthEnv>

const readJson = async (c: ClientContext): Promise<unknown> => {
  try {
    return await c.req.json()
  } catch (cause) {
    throw new GatewayError('invalid_request', 'The request body is not valid JSON.', { cause })
  }
}

const readForm = async (c: ClientContext): Promise<FormData> => {
  try {
    return await c.req.formData()
  } catch (cause) {
    throw new GatewayError('invalid_request', 'The request body is not a valid multipart form.', { cause })
  }
}

/**
 * clientAuth has checked the model already, reading it on its own. Checked
 * again on the name that is actually used, so that a request the two read
 * differently cannot get past the token's restriction.
 */
const requireModel = (c: ClientContext, model: string): void => {
  if (isModelAllowed(c.get('accessToken'), model)) return
  throw new GatewayError('permission_denied', 'This access token may not use the requested model.')
}

// ----------------------------------------------------------- streaming

const isBunServer = (env: unknown): env is { timeout: (request: Request, seconds: number) => void } =>
  typeof env === 'object' && env !== null && 'timeout' in env && typeof env.timeout === 'function'

/**
 * Bun drops a connection after idleTimeout, at most 255 seconds, and a model
 * can think for longer than that before it says anything.
 */
const allowSilence = (c: ClientContext): void => {
  const env: unknown = c.env
  if (isBunServer(env)) env.timeout(c.req.raw, 0)
}

interface Client {
  /** Aborted when the client goes away. */
  signal: AbortSignal
  onCancel: () => void
}

const clientOf = (c: ClientContext): Client => {
  // The request's own signal need not fire when the body is cancelled.
  const cancelled = new AbortController()
  return {
    signal: AbortSignal.any([c.req.raw.signal, cancelled.signal]),
    onCancel: () => cancelled.abort(new DOMException('The client closed the request', 'AbortError'))
  }
}

interface LateAnswer<T> extends Client {
  framesOf: (answer: T) => AsyncIterable<SseFrame>
  /** The status is already sent, so a failure has to be an event. */
  framesOfError: (error: GatewayError) => AsyncIterable<SseFrame>
  keepAliveMs?: number
}

/** Begins an SSE answer before there is anything to say, so the client goes on waiting. */
const answerLate = <T>(c: ClientContext, pending: Promise<T>, late: LateAnswer<T>): Response => {
  const { signal, onCancel, framesOf, framesOfError, keepAliveMs } = late
  // The handler is done from here on, and a shutdown would not wait for it.
  pendingWrites.track(pending)
  const frames = async function* () {
    yield* await pending.then(framesOf).catch((error: unknown) => {
      const shown = toGatewayError(error)
      if (shown.status >= 500 && !signal.aborted) logServerError(c, error, shown, 'request failed')
      return framesOfError(shown)
    })
  }
  return sseResponse(frames(), { onCancel, keepAliveMs, isOverdue: true })
}

// ---------------------------------------------------------------- chat

interface ChatCall extends StreamTiming {
  request: CanonicalChatRequest
  body: unknown
  encoder: ChatEncoder
  /** Only Gemini has a second way to stream. */
  asJsonArray?: boolean
}

type StreamAnswer = Extract<ChatAnswer, { type: 'stream' }>

const requireStream = (answer: ChatAnswer): StreamAnswer => {
  if (answer.type === 'stream') return answer
  throw new GatewayError('internal_error', 'The upstream did not stream its answer.')
}

async function* failedStream(error: GatewayError): AsyncGenerator<CanonicalStreamEvent> {
  yield { type: 'error', error }
}

const answerChat = async (c: ClientContext, router: GatewayRouter, call: ChatCall): Promise<Response> => {
  const { request, body, encoder, asJsonArray = false, keepAliveMs, graceMs = DEFAULT_KEEP_ALIVE_MS } = call
  requireModel(c, request.model)
  allowSilence(c)
  const { signal, onCancel } = clientOf(c)
  const contextFor = (model: string): EncodeContext => ({
    request,
    body,
    path: c.req.path,
    id: randomUUID().replaceAll('-', ''),
    model,
    createdAtMs: dayjs().valueOf()
  })
  const framesOf = ({ model, events }: Pick<StreamAnswer, 'model' | 'events'>) =>
    encoder.encodeStream(events, contextFor(model))

  const pending = router.chat(request, { token: c.get('accessToken'), signal })
  // JSON has no comments, so only an SSE answer can begin before the model does.
  const answer = request.stream && !asJsonArray ? await within(pending, graceMs) : await pending
  if (answer === null) {
    return answerLate(c, pending, {
      signal,
      onCancel,
      keepAliveMs,
      framesOf: (settled) => framesOf(requireStream(settled)),
      framesOfError: (error) => framesOf({ model: request.model, events: failedStream(error) })
    })
  }
  if (answer.type === 'response') return c.json(encoder.encodeResponse(answer.response, contextFor(answer.model)))
  const frames = framesOf(answer)
  return asJsonArray ? jsonArrayResponse(frames, onCancel) : sseResponse(frames, { onCancel, keepAliveMs })
}

// -------------------------------------------------------------- images

async function* imageFrames(response: CanonicalImageResponse, request: CanonicalImageRequest) {
  yield* encodeImageStream(response, request)
}

async function* imageErrorFrames(error: GatewayError, path: string): AsyncGenerator<SseFrame> {
  yield { event: 'error', data: { type: 'error', ...errorBody(error, path) } }
}

const answerImage = async (
  c: ClientContext,
  router: GatewayRouter,
  request: CanonicalImageRequest,
  { keepAliveMs, graceMs = DEFAULT_KEEP_ALIVE_MS }: StreamTiming
): Promise<Response> => {
  requireModel(c, request.model)
  allowSilence(c)
  const { signal, onCancel } = clientOf(c)
  const pending = router.image(request, { token: c.get('accessToken'), signal })
  if (!request.stream) return c.json(encodeImageResponse(await pending))
  // The vendors are called without streaming, so an image that takes minutes
  // is minutes without a byte, and proxies give up long before.
  const answer = await within(pending, graceMs)
  const framesOf = (response: CanonicalImageResponse) => imageFrames(response, request)
  if (answer !== null) return sseResponse(framesOf(answer), { onCancel, keepAliveMs })
  return answerLate(c, pending, {
    signal,
    onCancel,
    keepAliveMs,
    framesOf,
    framesOfError: (error) => imageErrorFrames(error, c.req.path)
  })
}

// -------------------------------------------------------------- models

const allowedModels = async (c: ClientContext, router: GatewayRouter): Promise<ModelRoute[]> => {
  const token = c.get('accessToken')
  return (await router.listModels()).filter(({ modelName }) => isModelAllowed(token, modelName))
}

const findAllowedModel = async (c: ClientContext, router: GatewayRouter, rawId: string): Promise<ModelRoute> => {
  const id = canonicalModelName(rawId)
  const token = c.get('accessToken')
  if (!isModelAllowed(token, id)) {
    throw new GatewayError('model_not_found', `The model ${rawId} does not exist or is not enabled.`)
  }
  const found = await router.findRoute(id)
  if (found === null || !found.enabled || !isModelAllowed(token, found.modelName)) {
    throw new GatewayError('model_not_found', `The model ${rawId} does not exist or is not enabled.`)
  }
  return found
}

const openaiModel = ({ modelName, createdAt }: ModelRoute) => ({
  id: modelName,
  object: 'model',
  created: dayjs(createdAt).unix(),
  owned_by: 'rialto'
})

const openaiModelList = (routes: ModelRoute[]) => ({
  object: 'list',
  data: routes.map(openaiModel)
})

const anthropicModel = ({ modelName, createdAt }: ModelRoute) => ({
  type: 'model',
  id: modelName,
  display_name: modelName,
  created_at: dayjs(createdAt).toISOString()
})

const anthropicModelList = (routes: ModelRoute[]) => {
  const names = routes.map(({ modelName }) => modelName)
  const [first] = names
  const last = names.at(-1)
  return {
    data: routes.map(anthropicModel),
    has_more: false,
    first_id: first === undefined ? null : first,
    last_id: last === undefined ? null : last
  }
}

const geminiModel = ({ modelName }: ModelRoute) => ({
  name: `models/${modelName}`,
  baseModelId: modelName,
  version: '1',
  displayName: modelName,
  supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens']
})

const geminiModelList = (routes: ModelRoute[]) => ({
  models: routes.map(geminiModel)
})

// -------------------------------------------------------------- routes

// Names may hold slashes. Not `.+`, which a line break would get past.
const MODEL_PATH = '/models/:id{[\\s\\S]+}'

export const createV1Routes = (deps: GatewayRouteDeps = {}): Hono<ClientAuthEnv> => {
  const { keepAliveMs, graceMs, ...gateway } = deps
  const timing: StreamTiming = { keepAliveMs, graceMs }
  const router = createGatewayRouter(gateway)
  const app = new Hono<ClientAuthEnv>()

  app.post('/messages', async (c) => {
    const body = await readJson(c)
    const request = decodeAnthropicRequest(body, { beta: c.req.header('anthropic-beta') })
    return answerChat(c, router, { request, body, encoder: anthropicEncoder, ...timing })
  })

  app.post('/messages/count_tokens', async (c) => {
    const request = decodeAnthropicCountRequest(await readJson(c))
    requireModel(c, request.model)
    return c.json({ input_tokens: estimateTokens(request) })
  })

  app.post('/chat/completions', async (c) => {
    const body = await readJson(c)
    return answerChat(c, router, {
      request: decodeOpenAIChatRequest(body),
      body,
      encoder: openaiChatEncoder,
      ...timing
    })
  })

  app.post('/responses', async (c) => {
    const body = await readJson(c)
    return answerChat(c, router, {
      request: decodeOpenAIResponsesRequest(body),
      body,
      encoder: openaiResponsesEncoder,
      ...timing
    })
  })

  app.post('/images/generations', async (c) =>
    answerImage(c, router, decodeImageGenerationRequest(await readJson(c)), timing)
  )

  app.post('/images/edits', async (c) =>
    answerImage(c, router, await decodeImageEditRequest(await readForm(c)), timing)
  )

  app.get('/models', async (c) => {
    const routes = await allowedModels(c, router)
    // Anthropic's clients ask the same URL and always send their version.
    const isAnthropic = c.req.header('anthropic-version') !== undefined
    return c.json(isAnthropic ? anthropicModelList(routes) : openaiModelList(routes))
  })

  app.get(MODEL_PATH, async (c) => {
    const found = await findAllowedModel(c, router, c.req.param('id'))
    const isAnthropic = c.req.header('anthropic-version') !== undefined
    return c.json(isAnthropic ? anthropicModel(found) : openaiModel(found))
  })

  return app
}

/** `<model>:<action>`; the model's own name may contain a colon. */
const splitAction = (value: string): { model: string; action: string } => {
  const at = value.lastIndexOf(':')
  return at === -1 ? { model: value, action: '' } : { model: value.slice(0, at), action: value.slice(at + 1) }
}

export const createV1BetaRoutes = (deps: GatewayRouteDeps = {}): Hono<ClientAuthEnv> => {
  const { keepAliveMs, graceMs, ...gateway } = deps
  const timing: StreamTiming = { keepAliveMs, graceMs }
  const router = createGatewayRouter(gateway)
  const app = new Hono<ClientAuthEnv>()

  app.get('/models', async (c) => c.json(geminiModelList(await allowedModels(c, router))))

  app.get(MODEL_PATH, async (c) => c.json(geminiModel(await findAllowedModel(c, router, c.req.param('id')))))

  app.post('/models/:modelAndAction', async (c) => {
    const { model, action } = splitAction(c.req.param('modelAndAction'))
    const stream = action === 'streamGenerateContent'
    if (!stream && action !== 'generateContent' && action !== 'countTokens') {
      throw new GatewayError('not_found', `Unknown action: ${action.length === 0 ? '(none)' : action}`)
    }
    const body = await readJson(c)
    const request = decodeGeminiRequest(body, { model, stream })
    if (action === 'countTokens') {
      requireModel(c, model)
      return c.json({ totalTokens: estimateTokens(request) })
    }
    const asJsonArray = c.req.query('alt') !== 'sse'
    return answerChat(c, router, { request, body, encoder: geminiEncoder, asJsonArray, ...timing })
  })

  return app
}
