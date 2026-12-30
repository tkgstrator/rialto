/**
 * What an answer cost when nobody said.
 *
 * Vendors report usage at the very end of a stream. One that is cut off
 * before that was still paid for, and some servers never report any. Either
 * would otherwise cost a client nothing against its token limit.
 */
import type {
  CanonicalChatRequest,
  CanonicalChatResponse,
  CanonicalImageRequest,
  CanonicalImageResponse,
  CanonicalResponsePart,
  CanonicalStreamEvent,
  CanonicalUsage
} from '@/core/ir'
import { ZERO_USAGE } from './router-helpers'
import { countText, estimateTokens, TOKENS_PER_FILE } from './transformers'

export const estimateInput = (request: CanonicalChatRequest): CanonicalUsage => ({
  ...ZERO_USAGE,
  inputTokens: estimateTokens(request)
})

export interface UsageMeter {
  observe: (event: CanonicalStreamEvent) => void
  /** The whole prompt and the output seen so far. */
  estimate: () => CanonicalUsage
}

export const createUsageMeter = (request: CanonicalChatRequest): UsageMeter => {
  const seen = { output: 0, reasoning: 0 }
  // Their input arrives in deltas, and then once more as a whole.
  const streamedTools = new Set<string>()
  return {
    observe: (event) => {
      if (event.type === 'text-delta' || event.type === 'tool-input-delta') seen.output += countText(event.delta)
      if (event.type === 'reasoning-delta') seen.reasoning += countText(event.delta)
      if (event.type === 'tool-input-start') streamedTools.add(event.id)
      if (event.type === 'tool-call' && !streamedTools.has(event.toolCallId)) seen.output += countText(event.input)
      if (event.type === 'file') seen.output += TOKENS_PER_FILE
    },
    estimate: () => ({
      ...estimateInput(request),
      outputTokens: Math.ceil(seen.output + seen.reasoning),
      reasoningTokens: Math.ceil(seen.reasoning)
    })
  }
}

export interface Measured {
  usage: CanonicalUsage
  isEstimated: boolean
}

/**
 * What was reported, with an estimate for whatever was not. Every prompt takes
 * tokens, and so does every output there is, so a 0 means nobody counted.
 */
export const completeUsage = (reported: CanonicalUsage, estimate: () => CanonicalUsage): Measured => {
  const hasInput = reported.inputTokens + reported.cacheReadTokens + reported.cacheWriteTokens > 0
  if (hasInput && reported.outputTokens > 0) return { usage: reported, isEstimated: false }
  const { inputTokens, outputTokens, reasoningTokens } = estimate()
  const hasOutput = reported.outputTokens > 0 || outputTokens === 0
  return {
    usage: {
      ...reported,
      ...(hasInput ? {} : { inputTokens }),
      ...(hasOutput ? {} : { outputTokens, reasoningTokens })
    },
    isEstimated: !hasInput || !hasOutput
  }
}

const asEvent = (part: CanonicalResponsePart): CanonicalStreamEvent => {
  if (part.type === 'text') return { type: 'text-delta', id: '', delta: part.text }
  if (part.type === 'reasoning') return { type: 'reasoning-delta', id: '', delta: part.text }
  return part
}

/** The usage of an answer that came in one piece. */
export const measureResponse = (request: CanonicalChatRequest, { content, usage }: CanonicalChatResponse): Measured => {
  const meter = createUsageMeter(request)
  for (const part of content) meter.observe(asEvent(part))
  return completeUsage(usage, meter.estimate)
}

export const estimateImageInput = ({ prompt }: CanonicalImageRequest): CanonicalUsage => ({
  ...ZERO_USAGE,
  inputTokens: Math.ceil(countText(prompt))
})

/** The usage of some images. An estimate is good for a token limit, not for a price. */
export const measureImages = (
  request: CanonicalImageRequest,
  { images, usage, isUsageComplete }: Pick<CanonicalImageResponse, 'images' | 'usage' | 'isUsageComplete'>
): Measured => {
  const estimate = () => ({ ...estimateImageInput(request), outputTokens: images.length * TOKENS_PER_FILE })
  return isUsageComplete ? { usage, isEstimated: false } : { ...completeUsage(usage, estimate), isEstimated: true }
}
