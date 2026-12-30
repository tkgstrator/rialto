/**
 * A rough token count, for `count_tokens` and `countTokens`.
 *
 * No vendor is asked and no tokenizer is loaded: which model will answer is
 * not decided until the request is routed. Clients use the number to judge
 * how full a context is, so it errs on the high side.
 */
import type { CanonicalChatRequest, CanonicalContentPart, CanonicalMessage } from '@/core/ir'

const CHARS_PER_TOKEN = 3.5
// Chinese, Japanese and Korean text comes to about one token a character.
const WIDE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g
const TOKENS_PER_MESSAGE = 4
export const TOKENS_PER_FILE = 1_600

export const countText = (text: string): number => {
  const wide = text.match(WIDE)
  const wideCount = wide === null ? 0 : wide.length
  return wideCount + (text.length - wideCount) / CHARS_PER_TOKEN
}

const countJson = (value: unknown): number => {
  const text = JSON.stringify(value)
  return text === undefined ? 0 : countText(text)
}

const countOutput = (output: Extract<CanonicalContentPart, { type: 'tool-result' }>['output']): number => {
  if (output.type === 'execution-denied') return 0
  if (output.type !== 'content')
    return typeof output.value === 'string' ? countText(output.value) : countJson(output.value)
  return output.value.reduce((sum, part) => sum + (part.type === 'text' ? countText(part.text) : TOKENS_PER_FILE), 0)
}

const countPart = (part: Exclude<CanonicalMessage, { role: 'system' }>['content'][number]): number => {
  switch (part.type) {
    case 'text':
    case 'reasoning':
      return countText(part.text)
    case 'tool-call':
      return countText(part.toolName) + countJson(part.input)
    case 'tool-result':
      return countOutput(part.output)
    case 'file':
      return part.data.type === 'text' ? countText(part.data.text) : TOKENS_PER_FILE
    default:
      return 0
  }
}

const countMessage = (message: CanonicalMessage): number => {
  if (message.role === 'system') return TOKENS_PER_MESSAGE + countText(message.content)
  return message.content.map(countPart).reduce((sum, count) => sum + count, TOKENS_PER_MESSAGE)
}

export const estimateTokens = ({ messages, tools }: CanonicalChatRequest): number =>
  Math.ceil(
    messages.map(countMessage).reduce((sum, count) => sum + count, 0) + (tools === undefined ? 0 : countJson(tools))
  )
