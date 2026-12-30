/** Canonical answers back into each surface's own format. */
import { describe, expect, test } from 'bun:test'
import { type CanonicalChatResponse, type CanonicalStreamEvent, type CanonicalUsage, GatewayError } from '@/core/ir'
import {
  anthropicEncoder,
  type ChatEncoder,
  decodeAnthropicRequest,
  decodeOpenAIResponsesRequest,
  type EncodeContext,
  geminiEncoder,
  openaiChatEncoder,
  openaiResponsesEncoder,
  type SseFrame
} from '@/gateway/transformers'
import type { Wire } from './helpers'

const USAGE: CanonicalUsage = {
  inputTokens: 10,
  cacheReadTokens: 30,
  cacheWriteTokens: 0,
  outputTokens: 25,
  reasoningTokens: 5
}

const RESPONSE: CanonicalChatResponse = {
  id: 'upstream',
  model: 'm',
  createdAtMs: 0,
  content: [
    { type: 'reasoning', text: 'Hmm', providerMetadata: { anthropic: { signature: 'SIG' } } },
    { type: 'text', text: 'Checking.' },
    { type: 'tool-call', toolCallId: 'v', toolName: 'search', input: '{}', providerExecuted: true },
    { type: 'tool-call', toolCallId: 'call_1', toolName: 'get_weather', input: '{"city":"Tokyo"}' }
  ],
  // What some vendors say even though they called a tool.
  finishReason: { unified: 'stop', raw: undefined },
  usage: USAGE,
  warnings: []
}

/** The same answer in pieces, with the call begun while the text is open. */
const EVENTS: CanonicalStreamEvent[] = [
  { type: 'reasoning-start', id: 'r' },
  { type: 'reasoning-delta', id: 'r', delta: 'Hmm' },
  { type: 'reasoning-delta', id: 'r', delta: '', providerMetadata: { anthropic: { signature: 'SIG' } } },
  { type: 'reasoning-end', id: 'r' },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'Check' },
  { type: 'text-delta', id: 't', delta: 'ing.' },
  { type: 'tool-input-start', id: 'call_1', toolName: 'get_weather' },
  { type: 'tool-input-start', id: 'call_2', toolName: 'get_time' },
  { type: 'tool-input-delta', id: 'call_1', delta: '{"city":' },
  { type: 'tool-input-delta', id: 'call_2', delta: '{}' },
  { type: 'tool-input-delta', id: 'call_1', delta: '"Tokyo"}' },
  { type: 'text-end', id: 't' },
  { type: 'tool-input-end', id: 'call_1' },
  { type: 'tool-call', toolCallId: 'call_1', toolName: 'get_weather', input: '{"city":"Tokyo"}' },
  { type: 'tool-input-end', id: 'call_2' },
  { type: 'tool-call', toolCallId: 'call_2', toolName: 'get_time', input: '{}' },
  { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage: USAGE }
]

const contextFor = (body: unknown = {}, path = '/v1/responses'): EncodeContext => ({
  request: { surface: 'openai-chat', model: 'm', stream: true, messages: [] },
  body,
  path,
  id: 'ID',
  model: 'm',
  createdAtMs: 0
})

const encode = async (
  encoder: ChatEncoder,
  events: CanonicalStreamEvent[] = EVENTS,
  context = contextFor()
): Promise<SseFrame[]> => {
  const source = (async function* () {
    yield* events
  })()
  return Array.fromAsync(encoder.encodeStream(source, context))
}

// Loosely typed on purpose: these are the wire formats, read as a client would.
const dataOf = (frames: SseFrame[]): Wire[] => frames.map(({ data }) => data)

describe('answers', () => {
  test('Anthropic', async () => {
    expect(anthropicEncoder.encodeResponse(RESPONSE, contextFor())).toMatchObject({
      id: 'msg_ID',
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: 'Hmm', signature: 'SIG' },
        { type: 'text', text: 'Checking.' },
        { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Tokyo' } }
      ],
      usage: { input_tokens: 10, cache_read_input_tokens: 30, output_tokens: 25 }
    })
    const frames = dataOf(await encode(anthropicEncoder))
    // One block at a time, although the calls were interleaved.
    const order = frames.flatMap(({ type, index }) => (type.startsWith('content_block') ? [index] : []))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    const json = frames.flatMap(({ index, delta }) =>
      delta?.partial_json === undefined ? [] : [[index, delta.partial_json]]
    )
    expect(
      json
        .filter(([index]) => index === 2)
        .map(([, part]) => part)
        .join('')
    ).toBe('{"city":"Tokyo"}')
    expect(
      json
        .filter(([index]) => index === 3)
        .map(([, part]) => part)
        .join('')
    ).toBe('{}')
  })

  test('Chat Completions', async () => {
    expect(openaiChatEncoder.encodeResponse(RESPONSE, contextFor())).toMatchObject({
      object: 'chat.completion',
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            content: 'Checking.',
            reasoning_content: 'Hmm',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' } }
            ]
          }
        }
      ],
      usage: {
        prompt_tokens: 40,
        completion_tokens: 25,
        total_tokens: 65,
        prompt_tokens_details: { cached_tokens: 30 }
      }
    })
    const context = contextFor({ stream_options: { include_usage: true } })
    const frames = dataOf(await encode(openaiChatEncoder, EVENTS, context))
    expect(frames.at(-1)).toBe('[DONE]')
    expect(frames.at(-2)).toMatchObject({ choices: [], usage: { total_tokens: 65 } })
    expect(frames.at(-3).choices[0].finish_reason).toBe('tool_calls')
    const calls = frames
      .slice(0, -1)
      .flatMap(({ choices }) =>
        choices.flatMap(({ delta }: Wire) => (delta.tool_calls === undefined ? [] : delta.tool_calls))
      )
    expect(calls.filter(({ id }: Wire) => id !== undefined).map(({ index, id }: Wire) => [index, id])).toEqual([
      [0, 'call_1'],
      [1, 'call_2']
    ])
    const plain = dataOf(await encode(openaiChatEncoder))
    expect(plain.filter((frame) => frame.usage !== undefined)).toEqual([])
  })

  test('Responses', async () => {
    const response: Wire = openaiResponsesEncoder.encodeResponse(RESPONSE, contextFor())
    expect(response).toMatchObject({ id: 'resp_ID', object: 'response', status: 'completed' })
    expect(response.output.map(({ type }: Wire) => type)).toEqual(['reasoning', 'message', 'function_call'])
    expect(response.usage).toMatchObject({ input_tokens: 40, output_tokens: 25, total_tokens: 65 })

    const frames = await encode(openaiResponsesEncoder)
    const events = dataOf(frames)
    expect(frames.every(({ event }, index) => event === events[index].type)).toBe(true)
    expect(events.map(({ sequence_number }) => sequence_number)).toEqual(events.map((_, index) => index))
    expect(events[0].type).toBe('response.created')
    const text = events.filter(({ type }) => type === 'response.output_text.delta').map(({ delta }) => delta)
    expect(text.join('')).toBe('Checking.')
    const last = events.at(-1)
    expect(last.type).toBe('response.completed')
    expect(last.response.output.map(({ type }: Wire) => type)).toEqual([
      'reasoning',
      'message',
      'function_call',
      'function_call'
    ])
    // Every delta belongs to an item that was announced under that id.
    const announced = new Set(
      events.flatMap(({ type, item }) => (type === 'response.output_item.added' ? [item.id] : []))
    )
    expect(events.every(({ item_id }) => item_id === undefined || announced.has(item_id))).toBe(true)
  })

  test('Responses: a custom tool goes out as a function and comes back as itself', async () => {
    const body = { model: 'm', input: 'x', tools: [{ type: 'custom', name: 'apply_patch' }] }
    expect(decodeOpenAIResponsesRequest(body).tools).toMatchObject([{ type: 'function', name: 'apply_patch' }])
    const input = JSON.stringify({ input: '*** Begin' })
    const events: CanonicalStreamEvent[] = [
      { type: 'tool-call', toolCallId: 'c', toolName: 'apply_patch', input },
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage: USAGE }
    ]
    const frames = dataOf(await encode(openaiResponsesEncoder, events, contextFor(body)))
    expect(frames.at(-1).response.output).toMatchObject([
      { type: 'custom_tool_call', call_id: 'c', name: 'apply_patch', input: '*** Begin' }
    ])
  })

  test('Gemini', async () => {
    const response: Wire = geminiEncoder.encodeResponse(RESPONSE, contextFor())
    expect(response.candidates[0]).toMatchObject({
      finishReason: 'STOP',
      content: {
        role: 'model',
        parts: [
          { text: 'Hmm', thought: true },
          { text: 'Checking.' },
          { functionCall: { id: 'call_1', name: 'get_weather', args: { city: 'Tokyo' } } }
        ]
      }
    })
    expect(response.usageMetadata).toEqual({
      promptTokenCount: 40,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 5,
      cachedContentTokenCount: 30,
      totalTokenCount: 65
    })
    const parts = dataOf(await encode(geminiEncoder)).flatMap(({ candidates }) => candidates[0].content.parts)
    expect(
      parts.filter(({ functionCall }) => functionCall !== undefined).map(({ functionCall }) => functionCall.name)
    ).toEqual(['get_weather', 'get_time'])
  })

  test('an error in the stream uses the surface’s own envelope', async () => {
    const failure: CanonicalStreamEvent[] = [{ type: 'error', error: new GatewayError('upstream_error', 'Broke') }]
    const last = async (encoder: ChatEncoder, path: string) =>
      (await encode(encoder, failure, contextFor({}, path))).at(-1)
    expect(await last(anthropicEncoder, '/v1/messages')).toMatchObject({ event: 'error', data: { type: 'error' } })
    expect(await last(openaiChatEncoder, '/v1/chat/completions')).toMatchObject({
      data: { error: { message: 'Broke' } }
    })
    expect(await last(openaiResponsesEncoder, '/v1/responses')).toMatchObject({ event: 'response.failed' })
    expect(await last(geminiEncoder, '/v1beta/models/m:streamGenerateContent')).toMatchObject({
      data: { error: { status: 'UNAVAILABLE' } }
    })
  })

  test('interrupted or errored finish events emit stream errors on every encoder', async () => {
    const interrupted: CanonicalStreamEvent[] = [
      { type: 'text-delta', id: 't', delta: 'part' },
      { type: 'finish', finishReason: { unified: 'interrupted', raw: undefined }, usage: USAGE }
    ]
    const last = async (encoder: ChatEncoder, path: string) =>
      (await encode(encoder, interrupted, contextFor({}, path))).at(-1)
    expect(await last(anthropicEncoder, '/v1/messages')).toMatchObject({ event: 'error', data: { type: 'error' } })
    expect(await last(openaiChatEncoder, '/v1/chat/completions')).toMatchObject({
      data: { error: { code: 'upstream_error' } }
    })
    expect(await last(openaiResponsesEncoder, '/v1/responses')).toMatchObject({ event: 'response.failed' })
    expect(await last(geminiEncoder, '/v1beta/models/m:streamGenerateContent')).toMatchObject({
      data: { error: { status: 'UNAVAILABLE' } }
    })
  })

  test('a signature survives a trip through every foreign surface', () => {
    const chat = anthropicEncoder.encodeResponse(
      {
        ...RESPONSE,
        content: [{ type: 'reasoning', text: 'x', providerMetadata: { google: { thoughtSignature: 'G' } } }]
      },
      contextFor()
    )
    const { messages } = decodeAnthropicRequest({
      model: 'm',
      max_tokens: 1,
      messages: [{ role: 'assistant', content: chat.content }]
    })
    expect(messages[0].content[0]).toMatchObject({ providerOptions: { google: { thoughtSignature: 'G' } } })
  })
})
