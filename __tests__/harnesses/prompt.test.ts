import { describe, expect, test } from 'bun:test'
import { type CanonicalMessage, GatewayError } from '@/core/ir'
import { serializePrompt } from '@/gateway/harnesses/prompt'
import { chatRequest } from './helpers'

const text = (value: string) => ({ type: 'text' as const, text: value })

describe('serializePrompt', () => {
  test('passes a single question through word for word', () => {
    expect(serializePrompt(chatRequest())).toEqual({ userPrompt: 'What is 17*23?' })
  })

  test('joins the system messages and keeps them out of the prompt', () => {
    const prompt = serializePrompt(
      chatRequest({
        messages: [
          { role: 'system', content: 'Be terse.' },
          { role: 'system', content: 'Use lowercase.' },
          { role: 'user', content: [text('Hi'), text('there')] }
        ]
      })
    )
    expect(prompt).toEqual({ systemPrompt: 'Be terse.\n\nUse lowercase.', userPrompt: 'Hi\nthere' })
  })

  test('writes a longer conversation out in order, without earlier thinking', () => {
    const { userPrompt } = serializePrompt(
      chatRequest({
        messages: [
          { role: 'user', content: [text('My name is Ada.')] },
          { role: 'assistant', content: [{ type: 'reasoning', text: 'SECRET THOUGHT' }, text('Hello Ada.')] },
          { role: 'user', content: [text('Who am I?')] }
        ]
      })
    )
    expect(userPrompt).toContain(
      '<user>\nMy name is Ada.\n</user>\n<assistant>\nHello Ada.\n</assistant>\n<user>\nWho am I?\n</user>'
    )
    expect(userPrompt).not.toContain('SECRET THOUGHT')
  })

  test('rejects tools', () => {
    const request = chatRequest({ tools: [{ type: 'function', name: 'f', inputSchema: { type: 'object' } }] })
    expect(() => serializePrompt(request)).toThrow(
      new GatewayError('invalid_request', 'Tools are not supported on CLI harness backends')
    )
    expect(serializePrompt(chatRequest({ tools: [] })).userPrompt).toBe('What is 17*23?')
  })

  const UNSUPPORTED: [string, CanonicalMessage][] = [
    [
      'tool history',
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: '1', toolName: 'f', input: {} }] }
    ],
    ['files', { role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: { type: 'data', data: 'AA' } }] }]
  ]

  test.each(UNSUPPORTED)('rejects %s', (_name, message) => {
    expect(() => serializePrompt(chatRequest({ messages: [message] }))).toThrow(GatewayError)
  })

  test('rejects a request with nothing to answer', () => {
    expect(() => serializePrompt(chatRequest({ messages: [{ role: 'system', content: 'Be terse.' }] }))).toThrow(
      'The request has no user message'
    )
  })
})
