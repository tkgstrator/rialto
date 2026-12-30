/** What a client may count on in an answer, and the CLIs cannot promise. */
import type { CanonicalChatRequest } from '@/core/ir'

/**
 * Why no CLI can answer the request the way it asks; null when they can.
 *
 * Sampling settings shape an answer and are left out with a warning. These
 * are different: a client parses JSON, or relies on where the text ends or on
 * how long, and dear, it can get, and is let down by an answer that ignores
 * them. Anthropic's format requires max_tokens, so its requests all have one.
 */
export const outputRefusal = (request: CanonicalChatRequest): string | null => {
  const { responseFormat, stopSequences, maxOutputTokens } = request
  if (responseFormat?.type === 'json') {
    return 'Structured output (JSON) is not supported on CLI harness targets; configure an API key target for this model.'
  }
  if (stopSequences !== undefined && stopSequences.length > 0) {
    return 'Stop sequences are not supported on CLI harness targets; configure an API key target for this model.'
  }
  if (maxOutputTokens !== undefined) {
    return 'An output limit (max_tokens) is not supported on CLI harness targets; configure an API key target for this model.'
  }
  return null
}
