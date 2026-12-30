/**
 * Vendors reached with an API key, by way of the AI SDK's provider models.
 *
 * The models are called directly (doGenerate, doStream). `generateText` and
 * `streamText` would add their own retries, tool loop and prompt checks, and
 * all three are the client's or the router's business here.
 */
import type { JSONObject, LanguageModelV4, LanguageModelV4StreamPart, SharedV4ProviderOptions } from '@ai-sdk/provider'
import {
  type CanonicalChatRequest,
  type CanonicalChatResponse,
  type CanonicalImageResponse,
  type CanonicalMessage,
  type CanonicalResponsePart,
  type CanonicalStreamEvent,
  type CanonicalTool,
  fromSdkUsage,
  GatewayError,
  toCallOptions
} from '@/core/ir'
import type { ApiKeyVendor } from '@/core/vendors'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { toUpstreamError } from '../sdk/errors'
import { isWebSearch, searchRefusal, searchToolFor, type WebSearchSpec, withMaxSearches } from '../sdk/web-search'
import { probeApiKeyEndpoint } from './api-key-probe'
import {
  type AccountProbe,
  BaseProvider,
  type ProviderAccount,
  type ProviderChatArgs,
  type ProviderChatResult,
  type ProviderImageArgs
} from './base'
import { connectionError, IMAGE_TIMEOUT_MS, PartialImageError } from './image-helpers'

export type ProviderModelArgs = Pick<ProviderChatArgs, 'account' | 'upstreamModel' | 'request'>
export type ProviderModelFactory = (args: ProviderModelArgs) => LanguageModelV4

type FunctionTool = Extract<CanonicalTool, { type: 'function' }>
type RunArgs = ProviderChatArgs & { signal: AbortSignal }

// Reasoning models can be silent for minutes. A connection that stays
// silent for longer than this is taken for dead.
const SILENCE_TIMEOUT_MS = 10 * 60_000
const BLOCKING_TIMEOUT_MS = 20 * 60_000

// ------------------------------------------------------------- request

export const withProviderOptions = (
  options: SharedV4ProviderOptions | undefined,
  provider: string,
  defaults: JSONObject
): SharedV4ProviderOptions => ({ ...options, [provider]: { ...defaults, ...options?.[provider] } })

export const hasStopSequences = ({ stopSequences }: CanonicalChatRequest): boolean =>
  stopSequences !== undefined && stopSequences.length > 0

export const withoutEncryptedReasoning = (request: CanonicalChatRequest): CanonicalChatRequest => ({
  ...request,
  messages: request.messages.map((message) =>
    message.role === 'assistant'
      ? { ...message, content: message.content.filter((part) => part.type !== 'reasoning') }
      : message
  )
})

/** Non-Anthropic vendors cannot read Anthropic's custom tool_reference blocks. */
const adaptToolReferences = (messages: CanonicalMessage[]): CanonicalMessage[] =>
  messages.map((message) => {
    if (message.role !== 'tool') return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'tool-result' || part.output.type !== 'content') return part
        return {
          ...part,
          output: {
            type: 'content',
            value: part.output.value.map((item) => {
              const anthropic = item.type === 'custom' ? item.providerOptions?.anthropic : undefined
              if (anthropic?.type === 'tool-reference' && typeof anthropic.toolName === 'string') {
                return { type: 'text' as const, text: `[tool_reference: ${anthropic.toolName}]` }
              }
              return item
            })
          }
        }
      })
    }
  })

// ------------------------------------------------------------- response

const isResponsePart = (part: { type: string }): part is CanonicalResponsePart =>
  ['text', 'reasoning', 'file', 'source', 'tool-call', 'tool-result'].includes(part.type)

const generate = async (model: LanguageModelV4, args: RunArgs): Promise<CanonicalChatResponse> => {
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
    content: result.content.filter(isResponsePart),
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

const stream = async (model: LanguageModelV4, args: RunArgs): Promise<AsyncIterable<CanonicalStreamEvent>> => {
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

// ------------------------------------------------------------- provider

export abstract class ApiKeyProvider extends BaseProvider {
  readonly kind = 'api_key' as const
  abstract readonly vendor: ApiKeyVendor

  /** Version segment included. Undefined where the account has to name one. */
  abstract readonly defaultBaseUrl: string | undefined
  /** How the ids of the vendor's own built-in tools start. */
  readonly nativeToolPrefix: string | undefined = undefined
  /** Only a local server can do without a key. */
  readonly allowsAnonymous: boolean = false
  readonly needsToolReferenceAdaptation: boolean = true
  /** Undefined when the vendor has no web search to hand another's over to. */
  readonly webSearchSpec: WebSearchSpec | undefined = undefined

  /** Appended to the base URL to check a key. */
  abstract readonly probePath: string
  abstract probeHeaders(apiKey: string): Record<string, string>

  abstract createLanguageModel(args: ProviderModelArgs): LanguageModelV4

  /**
   * Why the vendor cannot answer on the terms the client asked for; null when
   * it can. The router asks first, to leave out targets that cannot.
   */
  refuseRequest(request: CanonicalChatRequest): string | null {
    const { tools } = request
    if (tools === undefined) return null
    const refusal = tools.map((tool) => this.refuseTool(tool)).find((reason) => reason !== null)
    if (refusal !== undefined) return refusal
    const builtIn = tools.filter(({ type }) => type === 'provider')
    return builtIn.length === 0 ? null : this.refuseBuiltInTools(request, builtIn)
  }

  prepareRequest(request: CanonicalChatRequest): CanonicalChatRequest {
    const refusal = this.refuseRequest(request)
    if (refusal !== null) throw new GatewayError('invalid_request', refusal)
    const messages = this.needsToolReferenceAdaptation ? adaptToolReferences(request.messages) : request.messages
    const tools = request.tools?.map((tool) => this.adaptTool(tool, request))
    return this.prepareProviderRequest({ ...request, messages, tools }, request)
  }

  executeChat(args: ProviderChatArgs): Promise<ProviderChatResult> {
    return this.runChat(args, (modelArgs) => this.createLanguageModel(modelArgs))
  }

  /** A failure before the first output rejects; a later one is the stream's last event. */
  async runChat(args: ProviderChatArgs, createModel: ProviderModelFactory): Promise<ProviderChatResult> {
    const signal = args.signal === undefined ? new AbortController().signal : args.signal
    const prepared: RunArgs = { ...args, signal, request: this.prepareRequest(args.request) }
    try {
      return await this.send(prepared, createModel).catch((error: unknown) => {
        const request = this.retryRequestOnError(prepared.request, error)
        if (request === null) throw error
        return this.send({ ...prepared, request }, createModel)
      })
    } catch (error) {
      throw toUpstreamError(error)
    }
  }

  async executeImage(args: ProviderImageArgs): Promise<CanonicalImageResponse> {
    const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS)
    try {
      return await this.generateImages({ ...args, signal: AbortSignal.any([args.signal, timeout]) })
    } catch (error) {
      if (error instanceof PartialImageError) {
        const converted = toUpstreamError(connectionError(error.cause, args.signal, timeout))
        throw new PartialImageError(converted, error)
      }
      throw toUpstreamError(connectionError(error, args.signal, timeout))
    }
  }

  probe(account: ProviderAccount, signal?: AbortSignal): Promise<AccountProbe> {
    return probeApiKeyEndpoint({
      account,
      defaultBaseUrl: this.defaultBaseUrl,
      path: this.probePath,
      headers: (apiKey) => this.probeHeaders(apiKey),
      allowsAnonymous: this.allowsAnonymous,
      signal
    })
  }

  protected isNativeTool(tool: CanonicalTool): boolean {
    if (tool.type === 'function') return true
    return this.nativeToolPrefix !== undefined && tool.id.startsWith(this.nativeToolPrefix)
  }

  /**
   * Terms that only matter with tools the vendor runs. A function is run by the
   * client, so max_tool_calls does not count it and has nothing to limit there.
   */
  protected refuseBuiltInTools(request: CanonicalChatRequest, _builtIn: CanonicalTool[]): string | null {
    if (request.maxToolCalls === undefined) return null
    return `max_tool_calls is not supported by ${this.vendor} with these tools. Remove it, or use a model served by OpenAI.`
  }

  protected adaptFunctionTool(tool: FunctionTool, _request: CanonicalChatRequest): CanonicalTool {
    return tool
  }

  /** Last changes to `adapted`; `original` is what the client sent. */
  protected prepareProviderRequest(
    adapted: CanonicalChatRequest,
    _original: CanonicalChatRequest
  ): CanonicalChatRequest {
    return adapted
  }

  protected postProcessParts(parts: CanonicalResponsePart[]): CanonicalResponsePart[] {
    return parts
  }

  /** The request to try once more with the same account, or null to give up. */
  protected retryRequestOnError(_request: CanonicalChatRequest, _error: unknown): CanonicalChatRequest | null {
    return null
  }

  protected generateImages(args: ProviderImageArgs): Promise<CanonicalImageResponse> {
    return super.executeImage(args)
  }

  private refuseTool(tool: CanonicalTool): string | null {
    if (tool.type === 'function' || this.isNativeTool(tool)) return null
    if (isWebSearch(tool)) return searchRefusal(tool, this.vendor, this.webSearchSpec)
    return `Tool "${tool.name}" (${tool.id}) is specific to its native provider and is not supported by ${this.vendor}.`
  }

  private adaptTool(tool: CanonicalTool, request: CanonicalChatRequest): CanonicalTool {
    if (tool.type === 'function') return this.adaptFunctionTool(tool, request)
    if (this.isNativeTool(tool) || !isWebSearch(tool)) return tool
    const search = searchToolFor(withMaxSearches(tool, request.maxToolCalls), this.webSearchSpec)
    return search === null ? tool : search
  }

  private async send(args: RunArgs, createModel: ProviderModelFactory): Promise<ProviderChatResult> {
    const model = createModel(args)
    if (args.request.stream) return stream(model, args)
    const response = await generate(model, args)
    return { ...response, content: this.postProcessParts(response.content) }
  }
}
