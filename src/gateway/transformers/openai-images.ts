/**
 * OpenAI Images: `POST /v1/images/generations` (JSON) and
 * `POST /v1/images/edits` (multipart form).
 */
import { z } from 'zod'
import {
  type CanonicalImage,
  type CanonicalImageFile,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  GatewayError
} from '@/core/ir'
import { NameSchema, optional, parseBody, type SseFrame, toSeconds } from './shared'

// A form has only text, so numbers and booleans are read from it as well.
const CountSchema = z.coerce.number().int()

const ImageSettingsSchema = z.object({
  model: NameSchema,
  prompt: NameSchema,
  n: CountSchema.min(1).max(10).nullish(),
  stream: z.union([z.boolean(), z.stringbool()]).default(false),
  size: NameSchema.nullish(),
  // Not OpenAI's; Gemini and Imagen take a ratio rather than a size.
  aspect_ratio: NameSchema.nullish(),
  quality: NameSchema.nullish(),
  style: NameSchema.nullish(),
  background: NameSchema.nullish(),
  moderation: NameSchema.nullish(),
  output_format: NameSchema.nullish(),
  output_compression: CountSchema.min(0).max(100).nullish(),
  partial_images: CountSchema.min(0).max(3).nullish(),
  input_fidelity: NameSchema.nullish(),
  user: NameSchema.nullish()
})

const toRequest = (body: unknown): CanonicalImageRequest => {
  const parsed = parseBody(ImageSettingsSchema, body)
  return {
    surface: 'openai-images',
    model: parsed.model,
    prompt: parsed.prompt,
    n: parsed.n === undefined || parsed.n === null ? 1 : parsed.n,
    stream: parsed.stream,
    size: optional(parsed.size),
    aspectRatio: optional(parsed.aspect_ratio),
    quality: optional(parsed.quality),
    style: optional(parsed.style),
    background: optional(parsed.background),
    moderation: optional(parsed.moderation),
    outputFormat: optional(parsed.output_format),
    outputCompression: optional(parsed.output_compression),
    partialImages: optional(parsed.partial_images),
    inputFidelity: optional(parsed.input_fidelity),
    user: optional(parsed.user)
  }
}

export const decodeImageGenerationRequest = (body: unknown): CanonicalImageRequest => toRequest(body)

const isFile = (value: unknown): value is File => value instanceof File

const toImageFile = async (file: File): Promise<CanonicalImageFile> => ({
  data: new Uint8Array(await file.arrayBuffer()),
  mediaType: file.type.length === 0 ? 'image/png' : file.type,
  filename: file.name
})

export const decodeImageEditRequest = async (form: FormData): Promise<CanonicalImageRequest> => {
  const settings = Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === 'string'))
  // One image is sent as `image`, several as repeated `image[]`.
  const images = [...form.getAll('image'), ...form.getAll('image[]')].filter(isFile)
  if (images.length === 0) throw new GatewayError('invalid_request', 'image: at least one image file is required.')
  const mask = form.get('mask')
  return {
    ...toRequest(settings),
    images: await Promise.all(images.map(toImageFile)),
    mask: isFile(mask) ? await toImageFile(mask) : undefined
  }
}

/** Left out unless the vendor counted everything: a 0 or a part would read as the whole bill. */
const usageFields = ({ usage, isUsageComplete }: CanonicalImageResponse): Record<string, unknown> => {
  if (!isUsageComplete) return {}
  const input = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const { outputTokens } = usage
  return { usage: { input_tokens: input, output_tokens: outputTokens, total_tokens: input + outputTokens } }
}

const imageFields = (image: CanonicalImage): Record<string, unknown> => ({
  ...(image.type === 'base64' ? { b64_json: image.base64 } : { url: image.url }),
  ...(image.revisedPrompt !== undefined && { revised_prompt: image.revisedPrompt })
})

export const encodeImageResponse = (response: CanonicalImageResponse): Record<string, unknown> => ({
  created: toSeconds(response.createdAtMs),
  data: response.images.map(imageFields),
  ...usageFields(response)
})

/**
 * For clients that asked to stream. The vendors are called without
 * streaming, so there are no partial images, which the protocol allows.
 */
export const encodeImageStream = (response: CanonicalImageResponse, request: CanonicalImageRequest): SseFrame[] => {
  const type = request.images === undefined ? 'image_generation.completed' : 'image_edit.completed'
  return response.images.map((image) => ({
    event: type,
    data: {
      type,
      created_at: toSeconds(response.createdAtMs),
      ...imageFields(image),
      output_format: image.mediaType.replace('image/', ''),
      ...usageFields(response)
    }
  }))
}
