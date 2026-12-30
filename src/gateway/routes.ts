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
import { type CanonicalChatRequest, type CanonicalImageRequest, GatewayError } from '@/core/ir'
import type { ModelRoute } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { createGatewayRouter, type GatewayDeps, type GatewayRouter } from './router'
import { bareModelName } from './router-helpers'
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

export type GatewayRouteDeps = Partial<GatewayDeps>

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

const sse = ({ event, data }: SseFrame): string => {
  const name = event === undefined ? '' : `event: ${event}\n`
  return `${name}data: ${data === '[DONE]' ? data : JSON.stringify(data)}\n\n`
}

async function* sseChunks(frames: AsyncIterable<SseFrame>): AsyncGenerator<string> {
  for await (const frame of frames) yield sse(frame)
}

/** Gemini without `alt=sse`: one JSON array, written as it grows. */
async function* jsonArrayChunks(frames: AsyncIterable<SseFrame>): AsyncGenerator<string> {
  const state = { separator: '[' }
  for await (const { data } of frames) {
    yield `${state.separator}${JSON.stringify(data)}`
    state.separator = ',\r\n'
  }
  yield state.separator === '[' ? '[]' : ']'
}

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

const streamResponse = (chunks: AsyncGenerator<string>, contentType: string): Response => {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const next = await chunks.next()
      if (next.done === true) controller.close()
      else controller.enqueue(encoder.encode(next.value))
    },
    // The client left. Reaches the router, which ends the upstream request.
    cancel: async () => {
      await chunks.return(undefined)
    }
  })
  return new Response(body, {
    // Proxies that buffer would hold the answer back until it is complete.
    headers: { 'content-type': contentType, 'cache-control': 'no-cache', 'x-accel-buffering': 'no' }
  })
}

// ---------------------------------------------------------------- chat

interface ChatCall {
  request: CanonicalChatRequest
  body: unknown
  encoder: ChatEncoder
  /** Only Gemini has a second way to stream. */
  asJsonArray?: boolean
}

const answerChat = async (c: ClientContext, router: GatewayRouter, call: ChatCall): Promise<Response> => {
  const { request, body, encoder, asJsonArray = false } = call
  requireModel(c, request.model)
  allowSilence(c)
  const answer = await router.chat(request, { token: c.get('accessToken'), signal: c.req.raw.signal })
  const context: EncodeContext = {
    request,
    body,
    path: c.req.path,
    id: randomUUID().replaceAll('-', ''),
    model: answer.model,
    createdAtMs: dayjs().valueOf()
  }
  if (answer.type === 'response') return c.json(encoder.encodeResponse(answer.response, context))
  const frames = encoder.encodeStream(answer.events, context)
  return asJsonArray
    ? streamResponse(jsonArrayChunks(frames), 'application/json')
    : streamResponse(sseChunks(frames), 'text/event-stream')
}

const answerImage = async (
  c: ClientContext,
  router: GatewayRouter,
  request: CanonicalImageRequest
): Promise<Response> => {
  requireModel(c, request.model)
  allowSilence(c)
  const response = await router.image(request, { token: c.get('accessToken'), signal: c.req.raw.signal })
  if (!request.stream) return c.json(encodeImageResponse(response))
  const text = encodeImageStream(response, request).map(sse).join('')
  return new Response(text, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
}

// -------------------------------------------------------------- models

const allowedModels = async (c: ClientContext, router: GatewayRouter): Promise<ModelRoute[]> => {
  const token = c.get('accessToken')
  return (await router.listModels()).filter(({ modelName }) => isModelAllowed(token, modelName))
}

const findAllowedModel = async (c: ClientContext, router: GatewayRouter, rawId: string): Promise<ModelRoute> => {
  const id = bareModelName(rawId)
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

export const createV1Routes = (deps: GatewayRouteDeps = {}): Hono<ClientAuthEnv> => {
  const router = createGatewayRouter(deps)
  const app = new Hono<ClientAuthEnv>()

  app.post('/messages', async (c) => {
    const body = await readJson(c)
    const request = decodeAnthropicRequest(body, { beta: c.req.header('anthropic-beta') })
    return answerChat(c, router, { request, body, encoder: anthropicEncoder })
  })

  app.post('/messages/count_tokens', async (c) => {
    const request = decodeAnthropicCountRequest(await readJson(c))
    requireModel(c, request.model)
    return c.json({ input_tokens: estimateTokens(request) })
  })

  app.post('/chat/completions', async (c) => {
    const body = await readJson(c)
    return answerChat(c, router, { request: decodeOpenAIChatRequest(body), body, encoder: openaiChatEncoder })
  })

  app.post('/responses', async (c) => {
    const body = await readJson(c)
    return answerChat(c, router, { request: decodeOpenAIResponsesRequest(body), body, encoder: openaiResponsesEncoder })
  })

  app.post('/images/generations', async (c) => answerImage(c, router, decodeImageGenerationRequest(await readJson(c))))

  app.post('/images/edits', async (c) => answerImage(c, router, await decodeImageEditRequest(await readForm(c))))

  app.get('/models', async (c) => {
    const routes = await allowedModels(c, router)
    // Anthropic's clients ask the same URL and always send their version.
    const isAnthropic = c.req.header('anthropic-version') !== undefined
    return c.json(isAnthropic ? anthropicModelList(routes) : openaiModelList(routes))
  })

  app.get('/models/:id{.+}', async (c) => {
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
  const router = createGatewayRouter(deps)
  const app = new Hono<ClientAuthEnv>()

  app.get('/models', async (c) => c.json(geminiModelList(await allowedModels(c, router))))

  app.get('/models/:id{.+}', async (c) => c.json(geminiModel(await findAllowedModel(c, router, c.req.param('id')))))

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
    return answerChat(c, router, { request, body, encoder: geminiEncoder, asJsonArray })
  })

  return app
}
