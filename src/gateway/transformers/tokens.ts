/**
 * A token count, for `count_tokens` and `countTokens`.
 *
 * No vendor is asked: which model will answer is not decided until the
 * request is routed. The text is counted with the tokenizer of the GPT models
 * (o200k), so for any other vendor the number is an estimate.
 */
import { countTokens, setMergeCacheSize } from 'gpt-tokenizer'
import type { CanonicalChatRequest, CanonicalContentPart, CanonicalMessage } from '@/core/ir'

// Disable the unbounded-byte merge cache so long-lived server processes never retain request text pieces.
setMergeCacheSize(0)

// By default a text that quotes `<|endoftext|>` or the like throws.
const AS_PLAIN_TEXT = { disallowedSpecial: new Set<string>() }
// Above this cumulative length per request BPE on unbroken runs can stall the event loop (~1s/MB);
// fall back to a fast character estimate once the request budget is spent.
const MAX_BPE_CHARS = 200_000
const FALLBACK_CHARS_PER_TOKEN = 3.5
const TOKENS_PER_MESSAGE = 4
export const TOKENS_PER_FILE = 1_600

interface BpeBudget {
  remaining: number
}

const countWithBudget = (text: string, budget: BpeBudget): number => {
  if (text.length > budget.remaining) {
    budget.remaining = 0
    return Math.ceil(text.length / FALLBACK_CHARS_PER_TOKEN)
  }
  budget.remaining -= text.length
  return countTokens(text, AS_PLAIN_TEXT)
}

export const countText = (text: string): number => countWithBudget(text, { remaining: MAX_BPE_CHARS })

const countJson = (value: unknown, budget: BpeBudget): number => {
  const text = JSON.stringify(value)
  return text === undefined ? 0 : countWithBudget(text, budget)
}

const countOutput = (
  output: Extract<CanonicalContentPart, { type: 'tool-result' }>['output'],
  budget: BpeBudget
): number => {
  if (output.type === 'execution-denied') return 0
  if (output.type !== 'content')
    return typeof output.value === 'string' ? countWithBudget(output.value, budget) : countJson(output.value, budget)
  return output.value.reduce(
    (sum, part) => sum + (part.type === 'text' ? countWithBudget(part.text, budget) : TOKENS_PER_FILE),
    0
  )
}

const countPart = (
  part: Exclude<CanonicalMessage, { role: 'system' }>['content'][number],
  budget: BpeBudget
): number => {
  switch (part.type) {
    case 'text':
    case 'reasoning':
      return countWithBudget(part.text, budget)
    case 'tool-call':
      return countWithBudget(part.toolName, budget) + countJson(part.input, budget)
    case 'tool-result':
      return countOutput(part.output, budget)
    case 'file':
      return part.data.type === 'text' ? countWithBudget(part.data.text, budget) : TOKENS_PER_FILE
    default:
      return 0
  }
}

const countMessage = (message: CanonicalMessage, budget: BpeBudget): number => {
  if (message.role === 'system') return TOKENS_PER_MESSAGE + countWithBudget(message.content, budget)
  return message.content.map((part) => countPart(part, budget)).reduce((sum, count) => sum + count, TOKENS_PER_MESSAGE)
}

export const estimateTokens = ({ messages, tools }: CanonicalChatRequest): number => {
  const budget: BpeBudget = { remaining: MAX_BPE_CHARS }
  return (
    messages.map((message) => countMessage(message, budget)).reduce((sum, count) => sum + count, 0) +
    (tools === undefined ? 0 : countJson(tools, budget))
  )
}
