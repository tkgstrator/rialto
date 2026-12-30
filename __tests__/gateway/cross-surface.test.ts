/** Claude Code's format in, OpenAI's Responses API out, and back. */
import { afterEach, describe, expect, test } from 'bun:test'
import {
  account,
  createGateway,
  openaiTextJson,
  openaiToolCallJson,
  openaiToolCallStream,
  readSse,
  route,
  startUpstream
} from './helpers'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

const setup = (handler: Parameters<typeof startUpstream>[0]) => {
  const upstream = startUpstream(handler)
  running.push(upstream)
  const gateway = createGateway({
    accounts: [account('openai-1', 'openai', { baseUrl: `${upstream.url}/v1` })],
    routes: [
      route('gpt-6.3-astra', [{ vendor: 'openai', upstreamModel: 'gpt-6.3-astra' }], {
        inputPer1M: 10,
        outputPer1M: 100
      })
    ]
  })
  return { ...gateway, upstream }
}

const REQUEST = {
  model: 'gpt-6.3-astra',
  max_tokens: 1024,
  system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
  output_config: { effort: 'high' },
  messages: [{ role: 'user', content: 'Weather in Tokyo?' }],
  tools: [
    {
      name: 'get_weather',
      description: 'Current weather',
      input_schema: {
        type: 'object',
        properties: { city: { type: 'string' }, unit: { type: 'string' } },
        required: ['city']
      }
    }
  ]
}

describe('POST /v1/messages with tools, answered by OpenAI', () => {
  test('blocking', async () => {
    const { post, upstream, logs, recorded } = setup(openaiToolCallJson)
    const response = await post('/v1/messages', REQUEST)
    expect(response.status).toBe(200)
    const message = await response.json()

    expect(message).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'gpt-6.3-astra',
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 60, cache_read_input_tokens: 40, cache_creation_input_tokens: 0, output_tokens: 20 }
    })
    expect(message.id).toStartWith('msg_')
    expect(message.content).toEqual([
      { type: 'thinking', thinking: 'Need the weather.', signature: expect.any(String) },
      { type: 'tool_use', id: 'call_abc', name: 'get_weather', input: { city: 'Tokyo' } }
    ])

    const [call] = upstream.calls
    expect(call.path).toBe('/v1/responses')
    expect(call.headers.get('authorization')).toBe('Bearer secret-of-openai-1')
    expect(call.body).toMatchObject({
      model: 'gpt-6.3-astra',
      max_output_tokens: 1024,
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'high' }
    })
    // Not strict, or the optional `unit` would become required.
    expect(call.body.tools).toEqual([expect.objectContaining({ type: 'function', name: 'get_weather', strict: false })])

    expect(recorded).toEqual([{ tokenId: 'token-1', tokens: 120 }])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({
      accessTokenId: 'token-1',
      accountId: 'openai-1',
      vendor: 'openai',
      surface: 'anthropic-messages',
      status: 200,
      failoverCount: 0,
      inputTokens: 60,
      cacheReadTokens: 40,
      outputTokens: 20,
      errorCode: null
    })
    expect(logs[0].costUsd).toBeCloseTo((64 * 10 + 20 * 100) / 1_000_000, 10)
  })

  test('streaming', async () => {
    const { post, logs } = setup(openaiToolCallStream)
    const response = await post('/v1/messages', { ...REQUEST, stream: true })
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const frames = await readSse(response)

    expect(frames.every(({ event, data }) => event === data.type)).toBe(true)
    expect(frames.map(({ event }) => event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop'
    ])
    const [start, thinking, , signature, , tool, ...rest] = frames.map(({ data }) => data)
    expect(start.message).toMatchObject({ role: 'assistant', model: 'gpt-6.3-astra', content: [], stop_reason: null })
    expect(thinking).toMatchObject({ index: 0, content_block: { type: 'thinking' } })
    expect(signature.delta.type).toBe('signature_delta')
    expect(tool).toEqual({
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'call_abc', name: 'get_weather', input: {} }
    })
    const json = rest.flatMap(({ delta }) => (delta?.type === 'input_json_delta' ? [delta.partial_json] : [])).join('')
    expect(JSON.parse(json)).toEqual({ city: 'Tokyo' })
    expect(frames.at(-2)?.data).toMatchObject({
      delta: { stop_reason: 'tool_use' },
      usage: { input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 20 }
    })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 200, outputTokens: 20, errorCode: null })
  })

  test('the next turn returns the reasoning to OpenAI, as it was at the end', async () => {
    const { post, upstream } = setup((_, index) => (index === 0 ? openaiToolCallStream() : openaiTextJson('Sunny.')))
    const frames = await readSse(await post('/v1/messages', { ...REQUEST, stream: true }))
    const signature = frames.map(({ data }) => data).find(({ delta }) => delta?.type === 'signature_delta')
      .delta.signature

    const response = await post('/v1/messages', {
      ...REQUEST,
      messages: [
        ...REQUEST.messages,
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Need the weather.', signature },
            { type: 'tool_use', id: 'call_abc', name: 'get_weather', input: { city: 'Tokyo' } }
          ]
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_abc', content: '21 C' }] }
      ]
    })
    expect((await response.json()).content).toEqual([{ type: 'text', text: 'Sunny.' }])
    expect(upstream.calls[1].body.input).toEqual([
      { role: 'developer', content: 'Be brief.' },
      { role: 'user', content: [{ type: 'input_text', text: 'Weather in Tokyo?' }] },
      {
        type: 'reasoning',
        encrypted_content: 'ENCRYPTED',
        summary: [{ type: 'summary_text', text: 'Need the weather.' }]
      },
      expect.objectContaining({ type: 'function_call', call_id: 'call_abc', name: 'get_weather' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_abc', output: '21 C' })
    ])
  })

  test('reasoning another organization encrypted is dropped rather than failing the request', async () => {
    const { post, upstream } = setup((_, index) =>
      index === 0
        ? Response.json(
            {
              error: {
                message: 'could not be verified',
                type: 'invalid_request_error',
                code: 'invalid_encrypted_content'
              }
            },
            { status: 400 }
          )
        : openaiTextJson('Sunny.')
    )
    const signature = Buffer.from('rialto:openai:reasoningEncryptedContent:OTHER').toString('base64')
    const response = await post('/v1/messages', {
      ...REQUEST,
      messages: [
        { role: 'user', content: 'Hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'x', signature },
            { type: 'text', text: 'Hello' }
          ]
        },
        { role: 'user', content: 'Weather?' }
      ]
    })
    expect(response.status).toBe(200)
    expect(JSON.stringify(upstream.calls[0].body)).toContain('OTHER')
    expect(JSON.stringify(upstream.calls[1].body)).not.toContain('OTHER')
  })
})
