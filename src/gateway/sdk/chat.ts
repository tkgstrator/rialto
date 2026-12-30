/**
 * Chat through the vendors' APIs, by way of the AI SDK's provider models.
 *
 * The models are called directly (doGenerate, doStream). `generateText` and
 * `streamText` would add their own retries, tool loop and prompt checks, and
 * all three are the client's or the router's business here.
 */
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogle } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { APICallError, type LanguageModelV4, type LanguageModelV4StreamPart } from '@ai-sdk/provider'
import {
  type CanonicalChatRequest,
  type CanonicalChatResponse,
  type CanonicalResponsePart,
  type CanonicalStreamEvent,
  fromSdkUsage,
  GatewayError,
  toCallOptions
} from '@/core/ir'
import { type ApiKeyVendor, isApiKeyVendor } from '@/core/vendors'
import type { Account } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { apiKeyOf, baseUrlOf } from './account'
import { toUpstreamError } from './errors'
import { hasStopSequences, prepareRequest, withoutEncryptedReasoning } from './prepare'
import { asFetch, type Fetch, fetchFor } from './upstream-fetch'

export interface ChatExecutorArgs {
  account: Account
  upstreamModel: string
  request: CanonicalChatRequest
  /** Aborted when the client goes away. */
  signal: AbortSignal
}

/**
 * Sends one request with one account. A failure before the first output
 * rejects; a later one is the stream's last event.
 */
export type ChatExecutor = (
  args: ChatExecutorArgs
) => Promise<CanonicalChatResponse | AsyncIterable<CanonicalStreamEvent>>

export type LanguageModelFactory = (
  args: Pick<ChatExecutorArgs, 'account' | 'upstreamModel' | 'request'>
) => LanguageModelV4

// Reasoning models can be silent for minutes. A connection that stays
// silent for longer than this is taken for dead.
const SILENCE_TIMEOUT_MS = 10 * 60_000
const BLOCKING_TIMEOUT_MS = 20 * 60_000

/**
 * The SDK takes max_tokens to exclude the thinking budget and adds it on
 * top. A client that speaks Anthropic's format has already included it.
 */
const keepMaxTokens =
  (send: Fetch, maxTokens: number | undefined): Fetch =>
  (input, init) => {
    if (maxTokens === undefined || typeof init?.body !== 'string') return send(input, init)
    const body: unknown = JSON.parse(init.body)
    if (typeof body !== 'object' || body === null || !('max_tokens' in body) || typeof body.max_tokens !== 'number') {
      return send(input, init)
    }
    const max_tokens = Math.min(body.max_tokens, maxTokens)
    return send(input, { ...init, body: JSON.stringify({ ...body, max_tokens }) })
  }

const FACTORIES: Record<ApiKeyVendor, LanguageModelFactory> = {
  anthropic: ({ account, upstreamModel, request }) =>
    createAnthropic({
      apiKey: apiKeyOf(account),
      baseURL: baseUrlOf(account, 'https://api.anthropic.com/v1'),
      fetch: asFetch(
        keepMaxTokens(fetchFor(account), request.surface === 'anthropic-messages' ? request.maxOutputTokens : undefined)
      )
    })(upstreamModel),
  openai: ({ account, upstreamModel, request }) => {
    const provider = createOpenAI({
      apiKey: apiKeyOf(account),
      baseURL: baseUrlOf(account, 'https://api.openai.com/v1'),
      fetch: asFetch(fetchFor(account))
    })
    // The Responses API: with tools, newer models do not reason on Chat
    // Completions at all. But only the latter can stop at a sequence.
    return hasStopSequences(request) ? provider.chat(upstreamModel) : provider.responses(upstreamModel)
  },
  gemini: ({ account, upstreamModel }) =>
    createGoogle({
      apiKey: apiKeyOf(account),
      baseURL: baseUrlOf(account, 'https://generativelanguage.googleapis.com/v1beta'),
      fetch: asFetch(fetchFor(account))
    })(upstreamModel),
  openai_compat: ({ account, upstreamModel }) =>
    createOpenAICompatible({
      name: 'openaiCompatible',
      // Local servers often want none.
      apiKey: account.secretEnc === null ? undefined : apiKeyOf(account),
      baseURL: baseUrlOf(account),
      includeUsage: true,
      supportsStructuredOutputs: true,
      fetch: asFetch(fetchFor(account))
    })(upstreamModel)
}

export const createLanguageModel: LanguageModelFactory = (args) => {
  const { vendor } = args.account
  if (!isApiKeyVendor(vendor)) throw new GatewayError('internal_error', `${vendor} is not an API key vendor`)
  return FACTORIES[vendor](args)
}

// ------------------------------------------------------------- response

const isResponsePart = (part: { type: string }): part is CanonicalResponsePart =>
  ['text', 'reasoning', 'file', 'source', 'tool-call', 'tool-result'].includes(part.type)

/**
 * OpenAI returns one reasoning item as a part per summary paragraph, each
 * with a copy of the encrypted whole. Sent back like that it would count as
 * several items, so the paragraphs are joined again.
 */
const joinReasoning = (parts: CanonicalResponsePart[]): CanonicalResponsePart[] => {
  const joined: CanonicalResponsePart[] = []
  for (const part of parts) {
    const last = joined.at(-1)
    const itemId = part.providerMetadata?.openai?.itemId
    const isSameItem = itemId !== undefined && itemId === last?.providerMetadata?.openai?.itemId
    if (isSameItem && part.type === 'reasoning' && last?.type === 'reasoning') last.text += `\n\n${part.text}`
    else joined.push({ ...part })
  }
  return joined
}

const generate = async (model: LanguageModelV4, args: ChatExecutorArgs): Promise<CanonicalChatResponse> => {
  const abortSignal = AbortSignal.any([args.signal, AbortSignal.timeout(BLOCKING_TIMEOUT_MS)])
  const result = await model.doGenerate(toCallOptions(args.request, { abortSignal }))
  if (result.warnings.length > 0) {
    logger.warn(
      { vendor: args.account.vendor, upstreamModel: args.upstreamModel, warnings: result.warnings },
      'upstream SDK reported request warnings'
    )
  }
  return {
    id: result.response?.id === undefined ? '' : result.response.id,
    model: args.upstreamModel,
    createdAtMs: dayjs().valueOf(),
    content: joinReasoning(result.content.filter(isResponsePart)),
    finishReason: result.finishReason,
    usage: fromSdkUsage(result.usage),
    warnings: result.warnings,
    providerMetadata: result.providerMetadata
  }
}

/** null for parts that mean nothing outside the SDK. */
const toEvent = (part: LanguageModelV4StreamPart): CanonicalStreamEvent | null => {
  switch (part.type) {
    case 'finish':
      return { ...part, usage: fromSdkUsage(part.usage) }
    case 'error':
      return { type: 'error', error: toUpstreamError(part.error) }
    case 'stream-start':
    case 'ping':
    case 'raw':
    case 'custom':
    case 'reasoning-file':
    case 'tool-approval-request':
      return null
    default:
      return part
  }
}

/** Aborts when nothing has arrived for a while; every part starts it over. */
const createWatchdog = (timeoutMs: number) => {
  const controller = new AbortController()
  const expire = () => controller.abort(new DOMException('The upstream went silent', 'TimeoutError'))
  const state = { timer: setTimeout(expire, timeoutMs) }
  return {
    signal: controller.signal,
    reset: () => {
      clearTimeout(state.timer)
      state.timer = setTimeout(expire, timeoutMs)
    },
    stop: () => clearTimeout(state.timer)
  }
}

const stream = async (model: LanguageModelV4, args: ChatExecutorArgs): Promise<AsyncIterable<CanonicalStreamEvent>> => {
  const watchdog = createWatchdog(SILENCE_TIMEOUT_MS)
  // The generator below stops it too, but only if somebody still reads it.
  args.signal.addEventListener('abort', watchdog.stop, { once: true })
  // Ends the upstream request when the reader stops early.
  const reader = new AbortController()
  const abortSignal = AbortSignal.any([args.signal, watchdog.signal, reader.signal])
  const opened = await Promise.resolve(model.doStream(toCallOptions(args.request, { abortSignal }))).catch(
    (error: unknown) => {
      args.signal.removeEventListener('abort', watchdog.stop)
      watchdog.stop()
      throw error
    }
  )
  return (async function* () {
    try {
      for await (const part of opened.stream) {
        watchdog.reset()
        if (part.type === 'stream-start' && part.warnings.length > 0) {
          logger.warn(
            { vendor: args.account.vendor, upstreamModel: args.upstreamModel, warnings: part.warnings },
            'upstream SDK reported stream warnings'
          )
        }
        const event = toEvent(part)
        if (event !== null) yield event
      }
    } catch (error) {
      throw toUpstreamError(error)
    } finally {
      args.signal.removeEventListener('abort', watchdog.stop)
      watchdog.stop()
      reader.abort()
    }
  })()
}

// ------------------------------------------------------------- executor

/**
 * Encrypted reasoning can only be read by the organization it was made for.
 * After a failover to another one, the conversation goes on without it.
 */
const isForeignReasoning = (error: unknown): boolean =>
  APICallError.isInstance(error) &&
  error.statusCode === 400 &&
  error.responseBody?.includes('invalid_encrypted_content') === true

export const createSdkChatExecutor = (createModel: LanguageModelFactory = createLanguageModel): ChatExecutor => {
  const send: ChatExecutor = async (args) => {
    const model = createModel(args)
    return args.request.stream ? stream(model, args) : generate(model, args)
  }
  return async (args) => {
    const prepared = { ...args, request: prepareRequest(args.request, args.account.vendor) }
    try {
      return await send(prepared).catch((error: unknown) => {
        if (!isForeignReasoning(error)) throw error
        return send({ ...prepared, request: withoutEncryptedReasoning(prepared.request) })
      })
    } catch (error) {
      throw toUpstreamError(error)
    }
  }
}

export const executeSdkChat: ChatExecutor = createSdkChatExecutor()
