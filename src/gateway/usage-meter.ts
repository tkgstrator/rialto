/**
 * What an answer cost when nobody said.
 *
 * Vendors report usage at the very end of a stream. One that is cut off
 * before that was still paid for, and would otherwise cost a client nothing
 * against its token limit.
 */
import type { CanonicalChatRequest, CanonicalStreamEvent, CanonicalUsage } from '@/core/ir'
import { countText, estimateTokens, TOKENS_PER_FILE } from './transformers'

export const estimateInput = (request: CanonicalChatRequest): CanonicalUsage => ({
  inputTokens: estimateTokens(request),
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0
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
