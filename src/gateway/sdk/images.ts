/**
 * Images through the vendors' own SDKs, which take settings the AI SDK's
 * image call has no place for. Every answer comes back as base64.
 */
import { type Content, type GenerateContentResponse, GoogleGenAI, type Image as GoogleImage } from '@google/genai'
import OpenAI, { toFile } from 'openai'
import { z } from 'zod'
import {
  type CanonicalImage,
  type CanonicalImageFile,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalUsage,
  GatewayError,
  totalTokens
} from '@/core/ir'
import type { ApiKeyVendor } from '@/core/vendors'
import type { Account } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { apiKeyOf, baseUrlOf } from './account'
import { BilledError } from './billed-error'
import { toUpstreamError } from './errors'
import { asFetch, fetchFor } from './upstream-fetch'

export interface ImageExecutorArgs {
  account: Account
  upstreamModel: string
  request: CanonicalImageRequest
  signal: AbortSignal
}

export type ImageExecutor = (args: ImageExecutorArgs) => Promise<CanonicalImageResponse>

export type PartialImageResult = Pick<CanonicalImageResponse, 'images' | 'usage' | 'isUsageComplete'>

/**
 * Carried out of a parallel batch so failover only regenerates what failed.
 * Its usage is that of the calls that did succeed.
 */
export class PartialImageError extends BilledError {
  readonly images: CanonicalImage[]
  readonly isUsageComplete: boolean

  constructor(error: GatewayError, { images, usage, isUsageComplete }: PartialImageResult) {
    super(error, usage)
    this.images = images
    this.isUsageComplete = isUsageComplete
  }
}

export const IMAGE_VENDORS = ['openai', 'openai_compat', 'gemini'] as const satisfies ApiKeyVendor[]

const TIMEOUT_MS = 10 * 60_000
const NO_USAGE: CanonicalUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0
}

/** No prompt and no image takes 0 tokens, so a 0 means that nobody counted. */
const isMeasured = ({ inputTokens, cacheReadTokens, outputTokens }: CanonicalUsage): boolean =>
  inputTokens + cacheReadTokens > 0 && outputTokens > 0

const countOf = (value: number | undefined): number => (value === undefined ? 0 : value)

const noImage = (detail: string): GatewayError =>
  new GatewayError('invalid_request', `The model returned no image. ${detail}`.trim())

// --------------------------------------------------------------- OpenAI

// The SDK lists the values it knows. An unknown one is refused here, by
// name, rather than sent as something the vendor would guess at.
const OpenAISettingsSchema = z.object({
  background: z.enum(['transparent', 'opaque', 'auto']).optional(),
  moderation: z.enum(['low', 'auto']).optional(),
  outputFormat: z.enum(['png', 'webp', 'jpeg']).optional(),
  quality: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'auto', 'standard', 'hd']).optional(),
  style: z.enum(['vivid', 'natural']).optional(),
  inputFidelity: z.enum(['high', 'low']).optional()
})

const openaiSettings = (request: CanonicalImageRequest): z.infer<typeof OpenAISettingsSchema> => {
  const parsed = OpenAISettingsSchema.safeParse(request)
  if (parsed.success) return parsed.data
  const [issue] = parsed.error.issues
  throw new GatewayError('invalid_request', `${issue.path.join('.')}: ${issue.message}`)
}

const upload = ({ data, mediaType, filename }: CanonicalImageFile) =>
  toFile(data, filename === undefined ? 'image.png' : filename, { type: mediaType })

const openaiImages = async ({ account, upstreamModel, request, signal }: ImageExecutorArgs) => {
  const client = new OpenAI({
    apiKey: apiKeyOf(account),
    baseURL: baseUrlOf(account, account.vendor === 'openai' ? 'https://api.openai.com/v1' : undefined),
    // Explicit, or the SDK takes them from the environment.
    organization: null,
    project: null,
    fetch: asFetch(fetchFor(account)),
    // The router's next account is a better retry than the same one.
    maxRetries: 0,
    // Never reached: executeSdkImage gives up first.
    timeout: 2 * TIMEOUT_MS
  })
  const { background, moderation, outputFormat, quality, style, inputFidelity } = openaiSettings(request)
  const common = {
    model: upstreamModel,
    prompt: request.prompt,
    n: request.n,
    size: request.size,
    background,
    output_format: outputFormat,
    output_compression: request.outputCompression,
    user: request.user,
    // DALL-E answers with a URL otherwise; newer models refuse the field.
    response_format: upstreamModel.startsWith('dall-e') ? ('b64_json' as const) : undefined
  }
  const { images, mask } = request
  if (images === undefined) return client.images.generate({ ...common, quality, style, moderation }, { signal })
  if (quality === 'hd') throw new GatewayError('invalid_request', 'quality: "hd" is not available for edits.')
  return client.images.edit(
    {
      ...common,
      quality,
      input_fidelity: inputFidelity,
      image: await Promise.all(images.map(upload)),
      mask: mask === undefined ? undefined : await upload(mask)
    },
    { signal }
  )
}

// Compatible servers leave out the counts, or send null for them, whatever
// the SDK's types say.
const CountSchema = z.number().nonnegative().catch(0)
const OpenAIUsageSchema = z
  .object({ input_tokens: CountSchema, output_tokens: CountSchema })
  .catch({ input_tokens: 0, output_tokens: 0 })
  .transform(({ input_tokens: inputTokens, output_tokens: outputTokens }) => ({ inputTokens, outputTokens }))

const withOpenAI = async (args: ImageExecutorArgs): Promise<CanonicalImageResponse> => {
  const { data, usage, output_format: format, created } = await openaiImages(args)
  const mediaType = `image/${format === undefined ? 'png' : format}`
  const images = (data === undefined ? [] : data).flatMap((image): CanonicalImage[] => {
    const common = { mediaType, revisedPrompt: image.revised_prompt }
    if (image.b64_json !== undefined) return [{ ...common, type: 'base64', base64: image.b64_json }]
    return image.url === undefined ? [] : [{ ...common, type: 'url', url: image.url }]
  })
  if (images.length === 0) throw noImage('')
  const counts = OpenAIUsageSchema.safeParse(usage)
  const counted = { ...NO_USAGE, ...counts.data }
  return {
    model: args.upstreamModel,
    createdAtMs: created * 1000,
    images,
    usage: counted,
    isUsageComplete: isMeasured(counted)
  }
}

// --------------------------------------------------------------- Gemini

const RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'] as const

const ratioValue = (ratio: string): number => {
  const [width, height] = ratio.split(':').map(Number)
  return width / height
}

/** Google takes a ratio and a class of size where OpenAI takes pixels. */
const googleSize = ({ size, aspectRatio }: CanonicalImageRequest): { aspectRatio?: string; imageSize?: string } => {
  const pixels = size === undefined ? null : /^(\d+)x(\d+)$/.exec(size)
  if (pixels === null) return { aspectRatio }
  const [width, height] = [Number(pixels[1]), Number(pixels[2])]
  const distance = (ratio: string): number => Math.abs(Math.log(ratioValue(ratio) / (width / height)))
  const nearest = [...RATIOS].sort((a, b) => distance(a) - distance(b))[0]
  const longest = Math.max(width, height)
  // 1K is the default, and naming it is an error on models with one size.
  const larger = longest >= 3_000 ? '4K' : '2K'
  return {
    aspectRatio: aspectRatio === undefined ? nearest : aspectRatio,
    imageSize: longest < 1_900 ? undefined : larger
  }
}

const googleClient = (account: Account): GoogleGenAI => {
  // Accounts store the API version as part of the URL; this SDK wants the
  // two apart, and picks another version than the chat SDK when left to it.
  const url = baseUrlOf(account, 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '')
  const version = /\/(v\d+(?:alpha|beta)?)$/.exec(url)
  return new GoogleGenAI({
    // Explicit, or GOOGLE_GENAI_USE_VERTEXAI in the environment decides.
    vertexai: false,
    apiKey: apiKeyOf(account),
    httpOptions: {
      baseUrl: version === null ? url : url.slice(0, -version[0].length),
      apiVersion: version === null ? 'v1beta' : version[1],
      fetch: asFetch(fetchFor(account)),
      retryOptions: { attempts: 1 }
    }
  })
}

const base64Image = (image: GoogleImage | undefined): CanonicalImage[] =>
  image?.imageBytes === undefined
    ? []
    : [
        {
          type: 'base64',
          base64: image.imageBytes,
          mediaType: image.mimeType === undefined ? 'image/png' : image.mimeType
        }
      ]

const geminiUsage = (responses: GenerateContentResponse[]): CanonicalUsage =>
  responses.reduce((total, { usageMetadata: usage }) => {
    const cached = countOf(usage?.cachedContentTokenCount)
    const reasoning = countOf(usage?.thoughtsTokenCount)
    return {
      inputTokens: total.inputTokens + Math.max(0, countOf(usage?.promptTokenCount) - cached),
      outputTokens: total.outputTokens + countOf(usage?.candidatesTokenCount) + reasoning,
      cacheReadTokens: total.cacheReadTokens + cached,
      cacheWriteTokens: 0,
      reasoningTokens: total.reasoningTokens + reasoning
    }
  }, NO_USAGE)

const withGeminiImage = async ({ account, upstreamModel, request, signal }: ImageExecutorArgs) => {
  if (request.mask !== undefined) {
    throw new GatewayError('invalid_request', 'mask: Gemini image models take no mask; describe the area instead.')
  }
  const inputs = (request.images === undefined ? [] : request.images).map(({ data, mediaType }) => ({
    inlineData: { mimeType: mediaType, data: Buffer.from(data).toString('base64') }
  }))
  const contents: Content[] = [{ role: 'user', parts: [...inputs, { text: request.prompt }] }]
  const { models } = googleClient(account)
  // One image a call: these models have no count. Settle all so completed
  // images survive a partial 429/transient failure and are not billed twice.
  const settled = await Promise.allSettled(
    Array.from({ length: request.n }, () =>
      models.generateContent({
        model: upstreamModel,
        contents,
        config: {
          responseModalities: ['IMAGE', 'TEXT'],
          imageConfig: googleSize(request),
          abortSignal: signal
        }
      })
    )
  )
  const responses = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
  const failures = settled.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
  const parts = responses.flatMap(({ candidates }) => {
    const content = candidates?.[0]?.content?.parts
    return content === undefined ? [] : content.filter(({ thought }) => thought !== true)
  })
  const images = parts.flatMap(({ inlineData }) =>
    base64Image({ imageBytes: inlineData?.data, mimeType: inlineData?.mimeType })
  )
  const usage = geminiUsage(responses)
  const isUsageComplete = responses.every((response) => isMeasured(geminiUsage([response])))
  const answer = { model: upstreamModel, createdAtMs: dayjs().valueOf(), usage, isUsageComplete }
  if (failures.length > 0) {
    if (images.length >= request.n) {
      return { ...answer, images: images.slice(0, request.n) }
    }
    // Nothing to keep, perhaps, but a call that succeeded was still billed.
    if (images.length > 0 || totalTokens(usage) > 0) {
      throw new PartialImageError(
        new GatewayError('upstream_error', 'Partial image batch failed.', { cause: failures[0] }),
        { images, usage, isUsageComplete }
      )
    }
    throw failures[0]
  }
  // When it declines, the model says why in words.
  if (images.length === 0) {
    const words = parts.map(({ text }) => (text === undefined ? '' : text)).join(' ')
    throw new PartialImageError(noImage(words), { images, usage, isUsageComplete })
  }
  return { ...answer, images }
}

const generateWith = (args: ImageExecutorArgs): Promise<CanonicalImageResponse> => {
  const { vendor } = args.account
  if (vendor === 'openai' || vendor === 'openai_compat') return withOpenAI(args)
  if (vendor !== 'gemini') throw new GatewayError('internal_error', `${vendor} does not generate images`)
  if (args.upstreamModel.startsWith('imagen-')) {
    // Shut down for API keys: @google/genai refuses generateImages unless
    // it is talking to Vertex AI, which these accounts are not.
    throw new GatewayError(
      'invalid_request',
      'Google no longer serves Imagen models to API keys; point this model at a Gemini image model.'
    )
  }
  return withGeminiImage(args)
}

/** The SDKs each report a broken or cancelled connection in their own way. */
const connectionError = (error: unknown, client: AbortSignal, timeout: AbortSignal): unknown => {
  if (client.aborted) return new DOMException('The client closed the request', 'AbortError')
  if (timeout.aborted) return new DOMException('The upstream took too long', 'TimeoutError')
  if (!(error instanceof OpenAI.APIConnectionError)) return error
  // Refused by our own fetch, which says more than "connection error".
  if (error.cause instanceof GatewayError) return error.cause
  return new GatewayError('upstream_error', 'The upstream could not be reached.', { cause: error })
}

export const executeSdkImage: ImageExecutor = async (args) => {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  try {
    return await generateWith({ ...args, signal: AbortSignal.any([args.signal, timeout]) })
  } catch (error) {
    if (error instanceof PartialImageError) {
      const converted = toUpstreamError(connectionError(error.cause, args.signal, timeout))
      throw new PartialImageError(converted, error)
    }
    throw toUpstreamError(connectionError(error, args.signal, timeout))
  }
}
