/** What the image calls of every vendor have in common. */
import OpenAI from 'openai'
import { type CanonicalImage, type CanonicalImageResponse, type CanonicalUsage, GatewayError } from '@/core/ir'
import { BilledError } from '../sdk/billed-error'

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

export const IMAGE_TIMEOUT_MS = 10 * 60_000

export const NO_USAGE: CanonicalUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0
}

/** No prompt and no image takes 0 tokens, so a 0 means that nobody counted. */
export const isMeasured = ({ inputTokens, cacheReadTokens, outputTokens }: CanonicalUsage): boolean =>
  inputTokens + cacheReadTokens > 0 && outputTokens > 0

export const countOf = (value: number | undefined): number => (value === undefined ? 0 : value)

export const noImage = (detail: string): GatewayError =>
  new GatewayError('invalid_request', `The model returned no image. ${detail}`.trim())

/** The SDKs each report a broken or cancelled connection in their own way. */
export const connectionError = (error: unknown, client: AbortSignal, timeout: AbortSignal): unknown => {
  if (client.aborted) return new DOMException('The client closed the request', 'AbortError')
  if (timeout.aborted) return new DOMException('The upstream took too long', 'TimeoutError')
  if (!(error instanceof OpenAI.APIConnectionError)) return error
  // Refused by our own fetch, which says more than "connection error".
  if (error.cause instanceof GatewayError) return error.cause
  return new GatewayError('upstream_error', 'The upstream could not be reached.', { cause: error })
}
