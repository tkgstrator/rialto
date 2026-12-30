/**
 * Images through OpenAI's own SDK, which takes settings the AI SDK's image
 * call has no place for. Compatible servers speak the same API.
 */
import OpenAI, { toFile } from 'openai'
import { z } from 'zod'
import {
  type CanonicalImage,
  type CanonicalImageFile,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  GatewayError
} from '@/core/ir'
import { apiKeyOf, baseUrlOf } from '../sdk/account'
import { asFetch, fetchFor } from '../sdk/upstream-fetch'
import type { ProviderImageArgs } from './base'
import { IMAGE_TIMEOUT_MS, isMeasured, NO_USAGE, noImage } from './image-helpers'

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

const requestImages = async (
  { account, upstreamModel, request, signal }: ProviderImageArgs,
  defaultBaseUrl: string | undefined
) => {
  const client = new OpenAI({
    apiKey: apiKeyOf(account),
    baseURL: baseUrlOf(account, defaultBaseUrl),
    // Explicit, or the SDK takes them from the environment.
    organization: null,
    project: null,
    fetch: asFetch(fetchFor(account)),
    // The router's next account is a better retry than the same one.
    maxRetries: 0,
    // Never reached: ApiKeyProvider.executeImage gives up first.
    timeout: 2 * IMAGE_TIMEOUT_MS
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

export const executeOpenAIImages = async (
  args: ProviderImageArgs,
  defaultBaseUrl: string | undefined
): Promise<CanonicalImageResponse> => {
  const { data, usage, output_format: format, created } = await requestImages(args, defaultBaseUrl)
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
