/** What a client may count on in an answer, and the CLIs cannot promise. */
import type { CanonicalChatRequest } from '@/core/ir'

/**
 * Why no CLI can answer the request the way it asks; null when they can.
 *
 * Sampling settings shape an answer and are left out with a warning. These
 * two are different: a client parses JSON, or relies on where the text ends,
 * and would break on an answer that ignores them.
 */
export const outputRefusal = ({ responseFormat, stopSequences }: CanonicalChatRequest): string | null => {
  if (responseFormat?.type === 'json') {
    return 'Structured output (JSON) is not supported on CLI harness targets; configure an API key target for this model.'
  }
  if (stopSequences !== undefined && stopSequences.length > 0) {
    return 'Stop sequences are not supported on CLI harness targets; configure an API key target for this model.'
  }
  return null
}
