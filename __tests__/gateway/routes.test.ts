/** The endpoints as clients use them, and the other vendors' SDKs. */
import { afterEach, describe, expect, test } from 'bun:test'
import type { Vendor } from '@/generated/prisma/client'
import {
  account,
  createGateway,
  openaiTextStream,
  readSse,
  route,
  sseResponse,
  startUpstream,
  type Wire
} from './helpers'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

const setup = (vendor: Vendor, handler: Parameters<typeof startUpstream>[0]) => {
  const upstream = startUpstream(handler)
  running.push(upstream)
  const baseUrl = `${upstream.url}/${vendor === 'gemini' ? 'v1beta' : 'v1'}`
  const upstreamModel = vendor === 'gemini' ? 'gemini-3-pro' : 'claude-sonnet-4-5'
  const gateway = createGateway({
    accounts: [account('one', vendor, { baseUrl })],
    routes: [route('m', [{ vendor, upstreamModel }])]
  })
  return { ...gateway, upstream }
}

describe('GET models', () => {
  const routes = [route('a', []), route('b', []), route('off', [], { enabled: false })]

  test('lists what the token may use, in the caller’s format', async () => {
    const { app } = createGateway({
      accounts: [],
      routes,
      token: { restrictModels: true, allowedModels: ['b', 'off'] }
    })
    expect((await (await app.request('/v1/models')).json()).data.map(({ id }: { id: string }) => id)).toEqual(['b'])
    const anthropic = await app.request('/v1/models', { headers: { 'anthropic-version': '2023-06-01' } })
    expect(await anthropic.json()).toMatchObject({ data: [{ type: 'model', id: 'b' }], first_id: 'b', has_more: false })
    expect((await (await app.request('/v1beta/models')).json()).models).toMatchObject([{ name: 'models/b' }])
  })

  test('single-model lookup respects isModelAllowed on /v1 and /v1beta', async () => {
    const { app } = createGateway({
      accounts: [],
      routes,
      token: { restrictModels: true, allowedModels: ['b', 'off'] }
    })
    const openaiOk = await app.request('/v1/models/b')
    expect(openaiOk.status).toBe(200)
    expect(await openaiOk.json()).toMatchObject({ id: 'b', object: 'model', owned_by: 'rialto' })

    const anthropicOk = await app.request('/v1/models/b', { headers: { 'anthropic-version': '2023-06-01' } })
    expect(anthropicOk.status).toBe(200)
    expect(await anthropicOk.json()).toMatchObject({ type: 'model', id: 'b', display_name: 'b' })

    const geminiOk = await app.request('/v1beta/models/b')
    expect(geminiOk.status).toBe(200)
    expect(await geminiOk.json()).toMatchObject({ name: 'models/b', baseModelId: 'b', displayName: 'b' })

    expect((await app.request('/v1/models/a')).status).toBe(404)
    expect((await app.request('/v1/models/off')).status).toBe(404)
    expect((await app.request('/v1beta/models/a')).status).toBe(404)
    expect((await app.request('/v1beta/models/off')).status).toBe(404)
  })

  test('single-model lookup uses findRoute without scanning listEnabledRoutes', async () => {
    const calls = { find: 0, list: 0 }
    const { app } = createGateway({
      accounts: [],
      routes,
      deps: {
        store: {
          findRoute: async (name) => {
            calls.find += 1
            const found = routes.find(({ modelName }) => modelName === name)
            return found === undefined ? null : found
          },
          listEnabledRoutes: async () => {
            calls.list += 1
            return routes.filter(({ enabled }) => enabled)
          },
          saveLog: async () => undefined
        }
      }
    })
    expect((await app.request('/v1/models/b')).status).toBe(200)
    expect((await app.request('/v1beta/models/b')).status).toBe(200)
    expect(calls.find).toBe(2)
    expect(calls.list).toBe(0)
  })
})

test('a token’s restriction holds for the model that is really used', async () => {
  const { post, logs } = createGateway({
    accounts: [],
    routes: [route('ok:evil', [{ vendor: 'openai', upstreamModel: 'x' }])],
    token: { restrictModels: true, allowedModels: ['ok'] }
  })
  const body = { contents: [{ parts: [{ text: 'Hi' }] }] }
  expect((await post('/v1beta/models/ok:evil:generateContent', body)).status).toBe(403)
  expect(logs).toEqual([])
})

test('count_tokens answers without asking anyone', async () => {
  const { post } = createGateway({ accounts: [], routes: [] })
  const response = await post('/v1/messages/count_tokens', {
    model: 'm',
    messages: [{ role: 'user', content: 'Hello' }]
  })
  expect((await response.json()).input_tokens).toBeGreaterThan(0)
})

test('bad JSON is a 400 in the caller’s envelope', async () => {
  const { app } = createGateway({ accounts: [], routes: [] })
  const response = await app.request('/v1/messages', { method: 'POST', body: '{' })
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } })
})

describe('Gemini’s surface', () => {
  const body = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }

  test('streams as SSE with alt=sse, and as a JSON array without', async () => {
    const { post } = setup('openai', () => openaiTextStream(['Hel', 'lo']))
    const textOf = (chunks: Wire[]) =>
      chunks.flatMap(({ candidates }) => candidates[0].content.parts.map((part: Wire) => part.text)).join('')
    const sse = await readSse(await post('/v1beta/models/m:streamGenerateContent?alt=sse', body))
    expect(textOf(sse.map(({ data }) => data))).toBe('Hello')
    const array = await post('/v1beta/models/m:streamGenerateContent', body)
    expect(array.headers.get('content-type')).toBe('application/json')
    expect(textOf(await array.json())).toBe('Hello')
  })

  test('an unknown action is a 404 in Google’s envelope', async () => {
    const { post } = createGateway({ accounts: [], routes: [] })
    const response = await post('/v1beta/models/m:embedContent', body)
    expect(response.status).toBe(404)
    expect((await response.json()).error.status).toBe('NOT_FOUND')
  })
})

test('Anthropic to Anthropic keeps max_tokens, thinking and cache marks as sent', async () => {
  const { post, upstream } = setup('anthropic', () =>
    sseResponse([
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 90 }
        }
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Hm' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'NATIVE' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hi' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } },
      { type: 'message_stop' }
    ])
  )
  const response = await post('/v1/messages', {
    model: 'm',
    stream: true,
    max_tokens: 9000,
    thinking: { type: 'enabled', budget_tokens: 5000 },
    system: [{ type: 'text', text: 'Long', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'Hi' }]
  })
  const frames = (await readSse(response)).map(({ data }) => data)
  const signature = frames.find(({ delta }) => delta?.type === 'signature_delta')
  expect(signature.delta.signature).toBe('NATIVE')
  expect(frames.find(({ type }) => type === 'message_delta')).toMatchObject({
    delta: { stop_reason: 'end_turn' },
    usage: { input_tokens: 5, cache_read_input_tokens: 90, output_tokens: 7 }
  })
  const [{ headers, body }] = upstream.calls
  expect(headers.get('x-api-key')).toBe('secret-of-one')
  expect(body).toMatchObject({
    model: 'claude-sonnet-4-5',
    max_tokens: 9000,
    thinking: { type: 'enabled', budget_tokens: 5000 },
    system: [{ type: 'text', text: 'Long', cache_control: { type: 'ephemeral' } }]
  })
  expect(body.output_config).toBeUndefined()
})

test('Chat Completions to Gemini and back, with a tool', async () => {
  const { post, upstream } = setup('gemini', () =>
    Response.json({
      candidates: [
        {
          content: { role: 'model', parts: [{ functionCall: { name: 'f', args: { x: 1 } }, thoughtSignature: 'S' }] },
          finishReason: 'STOP'
        }
      ],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 }
    })
  )
  const response = await post('/v1/chat/completions', {
    model: 'm',
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [
      {
        type: 'function',
        function: { name: 'f', parameters: { type: 'object', properties: { x: { type: 'number' } } } }
      }
    ]
  })
  expect(await response.json()).toMatchObject({
    model: 'gemini-3-pro',
    choices: [
      { finish_reason: 'tool_calls', message: { tool_calls: [{ function: { name: 'f', arguments: '{"x":1}' } }] } }
    ],
    usage: { total_tokens: 6 }
  })
  expect(upstream.calls[0].path).toBe('/v1beta/models/gemini-3-pro:generateContent')
})

test('Responses to an OpenAI-compatible server, streaming', async () => {
  const chunk = (delta: object, finish_reason: string | null = null) => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'up',
    choices: [{ index: 0, delta, finish_reason }]
  })
  const { post, upstream } = setup('openai_compat', () => {
    const chunks = [
      chunk({ role: 'assistant', content: 'He' }),
      chunk({ content: 'y' }),
      chunk({}, 'stop'),
      { ...chunk({}), choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }
    ]
    const text = `${chunks.map((data) => `data: ${JSON.stringify(data)}\n\n`).join('')}data: [DONE]\n\n`
    return new Response(text, { headers: { 'content-type': 'text/event-stream' } })
  })
  const frames = await readSse(await post('/v1/responses', { model: 'm', input: 'Hi', stream: true }))
  expect(frames.at(-1)?.data).toMatchObject({
    type: 'response.completed',
    response: { output: [{ type: 'message', content: [{ text: 'Hey' }] }], usage: { total_tokens: 5 } }
  })
  expect(upstream.calls[0]).toMatchObject({
    path: '/v1/chat/completions',
    body: { stream_options: { include_usage: true } }
  })
})

test('a model id with control characters is refused before the database sees it', async () => {
  const looked: string[] = []
  const { app } = createGateway({
    accounts: [],
    routes: [],
    deps: {
      store: {
        findRoute: async (name) => {
          looked.push(name)
          return null
        },
        listEnabledRoutes: async () => [],
        saveLog: async () => undefined
      }
    }
  })
  for (const path of ['/v1/models/gpt%00', '/v1/models/a%0Ab', '/v1beta/models/gpt%00']) {
    expect((await app.request(path)).status).toBe(400)
  }
  expect(looked).toEqual([])
  expect((await app.request('/v1/models/gpt')).status).toBe(404)
})
