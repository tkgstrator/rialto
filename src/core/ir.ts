/**
 * The canonical request and response every wire format is translated through.
 *
 * Inbound surfaces decode into these types and encode out of them; vendors
 * and CLI harnesses only ever see these types. That keeps the work at one
 * adapter per surface and one per vendor, rather than one per pair.
 *
 * The shapes are the AI SDK's provider specification V4 (@ai-sdk/provider 4),
 * narrowed to what a gateway forwards. Prompt and stream parts are the SDK's
 * own types, so handing a request to an SDK model needs no conversion.
 * Usage, finish and errors are Rialto's: the gateway needs plain numbers to
 * bill by and one error type to fail over on.
 */
import type {
  JSONObject,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FilePart,
  LanguageModelV4FinishReason,
  LanguageModelV4FunctionTool,
  LanguageModelV4Message,
  LanguageModelV4ProviderTool,
  LanguageModelV4ReasoningPart,
  LanguageModelV4StreamPart,
  LanguageModelV4TextPart,
  LanguageModelV4ToolCallPart,
  LanguageModelV4ToolChoice,
  LanguageModelV4ToolResultPart,
  LanguageModelV4Usage,
  SharedV4ProviderMetadata,
  SharedV4ProviderOptions,
  SharedV4Warning
} from '@ai-sdk/provider'

export const INBOUND_SURFACE_IDS = [
  'anthropic-messages',
  'openai-chat',
  'openai-responses',
  'openai-images',
  'gemini-generate'
] as const

export type InboundSurfaceId = (typeof INBOUND_SURFACE_IDS)[number]

// ---------------------------------------------------------------- request

export type CanonicalContentPart =
  | LanguageModelV4TextPart
  | LanguageModelV4ReasoningPart
  | LanguageModelV4FilePart
  | LanguageModelV4ToolCallPart
  | LanguageModelV4ToolResultPart

export type CanonicalMessage = LanguageModelV4Message
/** A function the client runs, or a tool the vendor runs (web search, …). */
export type CanonicalTool = LanguageModelV4FunctionTool | LanguageModelV4ProviderTool
export type CanonicalToolChoice = LanguageModelV4ToolChoice

type SamplingOptions = Pick<
  LanguageModelV4CallOptions,
  | 'maxOutputTokens'
  | 'temperature'
  | 'topP'
  | 'topK'
  | 'presencePenalty'
  | 'frequencyPenalty'
  | 'stopSequences'
  | 'seed'
  | 'responseFormat'
  | 'reasoning'
>

export interface CanonicalChatRequest extends SamplingOptions {
  surface: InboundSurfaceId
  /** What the client asked for. The upstream name comes from the route. */
  model: string
  stream: boolean
  messages: CanonicalMessage[]
  tools?: CanonicalTool[]
  toolChoice?: CanonicalToolChoice
  /**
   * How many calls the vendor's own tools may make, all of them together. The
   * SDK has no such option; each vendor's equivalent is set in sdk/prepare.ts.
   */
  maxToolCalls?: number
  /** Vendor-only settings with no canonical field, keyed by SDK provider. */
  providerOptions?: SharedV4ProviderOptions
}

/** Hand a canonical request to an AI SDK language model. */
export const toCallOptions = (
  request: CanonicalChatRequest,
  transport: Pick<LanguageModelV4CallOptions, 'abortSignal' | 'headers'>
): LanguageModelV4CallOptions => {
  const { surface: _surface, model: _model, stream: _stream, maxToolCalls: _limit, messages, ...options } = request
  return { ...options, ...transport, prompt: messages }
}

// --------------------------------------------------------------- response

export interface CanonicalUsage {
  /** Uncached input only; add the two cache counts for the whole prompt. */
  inputTokens: number
  /** Includes reasoningTokens. */
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

const countOf = (value: number | undefined): number => (value === undefined || !Number.isFinite(value) ? 0 : value)

/** The SDK leaves unreported counts undefined; billing reads those as 0. */
export const fromSdkUsage = (usage: LanguageModelV4Usage): CanonicalUsage => {
  const { inputTokens: input, outputTokens: output } = usage
  const cacheReadTokens = countOf(input.cacheRead)
  const cacheWriteTokens = countOf(input.cacheWrite)
  const uncached =
    input.noCache === undefined ? countOf(input.total) - cacheReadTokens - cacheWriteTokens : countOf(input.noCache)
  const outputTokens =
    output.total === undefined ? countOf(output.text) + countOf(output.reasoning) : countOf(output.total)
  return {
    inputTokens: Math.max(0, uncached),
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: countOf(output.reasoning)
  }
}

/** Everything the request consumed, which is what a TPM limit counts. */
export const totalTokens = (usage: CanonicalUsage): number =>
  usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens

export type CanonicalFinishReason = LanguageModelV4FinishReason

export type CanonicalResponsePart = Extract<
  LanguageModelV4Content,
  { type: 'text' | 'reasoning' | 'file' | 'source' | 'tool-call' | 'tool-result' }
>

export interface CanonicalChatResponse {
  id: string
  /** The upstream model that answered. */
  model: string
  createdAtMs: number
  content: CanonicalResponsePart[]
  finishReason: CanonicalFinishReason
  usage: CanonicalUsage
  warnings: SharedV4Warning[]
  providerMetadata?: SharedV4ProviderMetadata
}

/**
 * One step of a streamed answer. A stream ends with exactly one `finish` or
 * one `error`.
 */
export type CanonicalStreamEvent =
  | Extract<
      LanguageModelV4StreamPart,
      {
        type:
          | 'response-metadata'
          | 'text-start'
          | 'text-delta'
          | 'text-end'
          | 'reasoning-start'
          | 'reasoning-delta'
          | 'reasoning-end'
          | 'tool-input-start'
          | 'tool-input-delta'
          | 'tool-input-end'
          | 'tool-call'
          | 'tool-result'
          | 'file'
          | 'source'
      }
    >
  | {
      type: 'finish'
      finishReason: CanonicalFinishReason
      usage: CanonicalUsage
      providerMetadata?: SharedV4ProviderMetadata
    }
  | { type: 'error'; error: GatewayError }

// ----------------------------------------------------------------- images

export interface CanonicalImageFile {
  data: Uint8Array
  mediaType: string
  filename?: string
}

/**
 * Wider than the SDK's image call: gpt-image and Gemini image settings the
 * SDK drops (quality, background, streaming partials, …) are kept, because
 * images go out through the vendors' own SDKs.
 */
export interface CanonicalImageRequest {
  surface: InboundSurfaceId
  model: string
  prompt: string
  n: number
  stream: boolean
  /** As sent: "1024x1024", "auto", … Each vendor maps it. */
  size?: string
  aspectRatio?: string
  quality?: string
  style?: string
  background?: string
  moderation?: string
  outputFormat?: string
  /** 0 to 100. */
  outputCompression?: number
  partialImages?: number
  /** Present for an edit, absent for a generation. */
  images?: CanonicalImageFile[]
  mask?: CanonicalImageFile
  inputFidelity?: string
  /** The end-user id some clients forward for abuse tracking. */
  user?: string
  extra?: JSONObject
}

export type CanonicalImage = { mediaType: string; revisedPrompt?: string } & (
  | { type: 'base64'; base64: string }
  | { type: 'url'; url: string }
)

export interface CanonicalImageResponse {
  model: string
  createdAtMs: number
  images: CanonicalImage[]
  usage: CanonicalUsage
  /** False when the vendor left some of it out, and `usage` is only a part. */
  isUsageComplete: boolean
}

// ----------------------------------------------------------------- errors

const STATUS_BY_CODE = {
  invalid_request: 400,
  authentication_failed: 401,
  permission_denied: 403,
  not_found: 404,
  model_not_found: 404,
  conflict: 409,
  request_too_large: 413,
  rate_limited: 429,
  upstream_rate_limited: 429,
  internal_error: 500,
  not_implemented: 501,
  upstream_error: 502,
  upstream_auth_failed: 502,
  no_account_available: 503,
  service_unavailable: 503,
  upstream_timeout: 504
} as const

export type GatewayErrorCode = keyof typeof STATUS_BY_CODE
export type GatewayErrorStatus = (typeof STATUS_BY_CODE)[GatewayErrorCode]

interface GatewayErrorOptions {
  retryAfterSeconds?: number
  /** Logged, never sent to the client. */
  cause?: unknown
}

/**
 * A failure in the gateway's own terms. The message is sent to the client,
 * so it must not contain credentials, upstream hosts or raw upstream bodies.
 */
export class GatewayError extends Error {
  readonly code: GatewayErrorCode
  readonly status: GatewayErrorStatus
  readonly retryAfterSeconds: number | undefined

  constructor(code: GatewayErrorCode, message: string, options: GatewayErrorOptions = {}) {
    super(message, { cause: options.cause })
    this.name = 'GatewayError'
    this.code = code
    this.status = STATUS_BY_CODE[code]
    this.retryAfterSeconds = options.retryAfterSeconds
  }
}

/**
 * Every slot of a CLI vendor is taken. A class of its own because the vendor's
 * other accounts share the queue, so waiting once more with each is useless.
 */
export class QueueSaturatedError extends GatewayError {
  constructor() {
    super('service_unavailable', 'CLI harness concurrency queue saturated')
  }
}

/**
 * The client left while its request was still waiting here. The upstream
 * never had it, so it cost nothing. Named like any other cancellation, which
 * is how the account is kept from being blamed.
 */
export class NotDispatchedError extends Error {
  constructor() {
    super('The client closed the request')
    this.name = 'AbortError'
  }
}
