/**
 * A chat request as the single prompt a headless CLI takes.
 */
import type { CanonicalChatRequest, CanonicalMessage } from '@/core/ir'
import { GatewayError } from '@/core/ir'

export interface SerializedPrompt {
  systemPrompt?: string
  userPrompt: string
}

interface Turn {
  role: 'user' | 'assistant'
  text: string
}

type ChatMessage = Exclude<CanonicalMessage, { role: 'system' }>

const textOf = (message: ChatMessage): string =>
  message.content
    .flatMap((part) => {
      if (part.type === 'text') return [part.text]
      // Earlier thinking is not part of the conversation the user saw.
      if (part.type === 'reasoning') return []
      if (part.type === 'file') {
        throw new GatewayError('invalid_request', 'Only text input is supported on CLI harness backends')
      }
      // Dropping these would leave the model answering a conversation with
      // holes in it.
      throw new GatewayError('invalid_request', 'Tool messages are not supported on CLI harness backends')
    })
    .join('\n')

const toTurn = (message: ChatMessage): Turn => ({
  role: message.role === 'assistant' ? 'assistant' : 'user',
  text: textOf(message)
})

const transcript = (turns: Turn[]): string =>
  [
    'Below is a conversation so far. Write the next assistant message, and nothing else.',
    '<conversation>',
    ...turns.map(({ role, text }) => `<${role}>\n${text}\n</${role}>`),
    '</conversation>'
  ].join('\n')

export const serializePrompt = (request: CanonicalChatRequest): SerializedPrompt => {
  if (request.tools !== undefined && request.tools.length > 0) {
    throw new GatewayError('invalid_request', 'Tools are not supported on CLI harness backends')
  }
  const systemPrompt = request.messages
    .flatMap((message) => (message.role === 'system' ? [message.content] : []))
    .filter((text) => text.trim().length > 0)
    .join('\n\n')
  const turns = request.messages
    .flatMap((message) => (message.role === 'system' ? [] : [toTurn(message)]))
    .filter(({ text }) => text.trim().length > 0)
  if (!turns.some(({ role }) => role === 'user')) {
    throw new GatewayError('invalid_request', 'The request has no user message')
  }
  // The usual single question goes through word for word.
  const userPrompt = turns.length === 1 ? turns[0].text : transcript(turns)
  return systemPrompt.length === 0 ? { userPrompt } : { systemPrompt, userPrompt }
}
