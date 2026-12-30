import { createGoogle } from '@ai-sdk/google'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import { type Content, type GenerateContentResponse, GoogleGenAI, type Image as GoogleImage } from '@google/genai'
import {
  type CanonicalChatRequest,
  type CanonicalImage,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalUsage,
  GatewayError,
  totalTokens
} from '@/core/ir'
import dayjs from '@/lib/dayjs'
import { apiKeyOf, baseUrlOf } from '../sdk/account'
import { asFetch, fetchFor } from '../sdk/upstream-fetch'
import type { WebSearchSpec } from '../sdk/web-search'
import { ApiKeyProvider, type ProviderModelArgs, withProviderOptions } from './api-key-base'
import type { ProviderAccount, ProviderImageArgs } from './base'
import { countOf, isMeasured, NO_USAGE, noImage, PartialImageError } from './image-helpers'

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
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

const googleClient = (account: ProviderAccount): GoogleGenAI => {
  // Accounts store the API version as part of the URL; this SDK wants the
  // two apart, and picks another version than the chat SDK when left to it.
  const url = baseUrlOf(account, DEFAULT_BASE_URL).replace(/\/+$/, '')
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

const executeGeminiImages = async ({
  account,
  upstreamModel,
  request,
  signal
}: ProviderImageArgs): Promise<CanonicalImageResponse> => {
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

const isImagen = (upstreamModel: string): boolean => upstreamModel.startsWith('imagen-')

export class GeminiProvider extends ApiKeyProvider {
  readonly vendor = 'gemini' as const
  readonly defaultBaseUrl = DEFAULT_BASE_URL
  readonly nativeToolPrefix = 'google.'
  readonly supportsImages = true
  readonly probePath = '/models?pageSize=1'
  readonly webSearchSpec: WebSearchSpec = {
    canHonor: () => false,
    toTool: () => ({ type: 'provider', id: 'google.google_search', name: 'google_search', args: {} })
  }

  supportsImageChat(upstreamModel: string): boolean {
    return !isImagen(upstreamModel)
  }

  probeHeaders(apiKey: string): Record<string, string> {
    return { 'x-goog-api-key': apiKey }
  }

  createLanguageModel({ account, upstreamModel }: ProviderModelArgs): LanguageModelV4 {
    return createGoogle({
      apiKey: apiKeyOf(account),
      baseURL: baseUrlOf(account, this.defaultBaseUrl),
      fetch: asFetch(fetchFor(account))
    })(upstreamModel)
  }

  protected prepareProviderRequest(
    adapted: CanonicalChatRequest,
    original: CanonicalChatRequest
  ): CanonicalChatRequest {
    // Gemini leaves its thoughts out unless asked, which reads as a stall.
    const wantsThoughts = original.reasoning !== undefined && original.reasoning !== 'none'
    if (original.surface === 'gemini-generate' || !wantsThoughts) return adapted
    const thinkingConfig = { includeThoughts: true }
    return {
      ...adapted,
      providerOptions: withProviderOptions(original.providerOptions, 'google', { thinkingConfig })
    }
  }

  protected async generateImages(args: ProviderImageArgs): Promise<CanonicalImageResponse> {
    if (isImagen(args.upstreamModel)) {
      // Shut down for API keys: @google/genai refuses generateImages unless
      // it is talking to Vertex AI, which these accounts are not.
      throw new GatewayError(
        'invalid_request',
        'Google no longer serves Imagen models to API keys; point this model at a Gemini image model.'
      )
    }
    return executeGeminiImages(args)
  }
}

export const geminiProvider = new GeminiProvider()
