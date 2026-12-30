/** `max_tool_calls` of the Responses API: how often the vendor's own tools may run. */
import { afterEach, describe, expect, test } from 'bun:test'
import { toCallOptions } from '@/core/ir'
import { decodeOpenAIResponsesRequest } from '@/gateway/transformers'
import type { Vendor } from '@/generated/prisma/client'
import { account, createGateway, openaiTextJson, route, startUpstream } from './helpers'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

const anthropicJson = (): Response =>
  Response.json({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude',
    content: [{ type: 'text', text: 'Hi' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 2 }
  })

const setup = (vendors: Vendor[]) => {
  const upstream = startUpstream(({ path }) => (path.endsWith('/messages') ? anthropicJson() : openaiTextJson('Hi')))
  running.push(upstream)
  const gateway = createGateway({
    accounts: vendors.map((vendor) => account(vendor, vendor, { baseUrl: `${upstream.url}/v1` })),
    routes: [
      route(
        'gpt',
        vendors.map((vendor) => ({ vendor, upstreamModel: 'm' }))
      )
    ]
  })
  return { ...gateway, upstream }
}

const SEARCH = { type: 'web_search' }
const FUNCTION = { type: 'function', name: 'f', parameters: { type: 'object', properties: {} } }
const ask = (overrides: object = {}) => ({
  model: 'gpt',
  input: 'Hi',
  max_tool_calls: 2,
  tools: [SEARCH],
  ...overrides
})

describe('decoding', () => {
  test('is part of the canonical request, and no option of the SDK', () => {
    const request = decodeOpenAIResponsesRequest(ask())
    expect(request.maxToolCalls).toBe(2)
    expect(toCallOptions(request, {})).not.toHaveProperty('maxToolCalls')
    expect(decodeOpenAIResponsesRequest(ask({ max_tool_calls: null })).maxToolCalls).toBeUndefined()
  })

  test.each([0, -1, 1.5, '2'])('%p is a 400', async (limit) => {
    const response = await setup(['openai']).post('/v1/responses', ask({ max_tool_calls: limit }))
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toContain('max_tool_calls')
  })
})

test.each([[[SEARCH]], [[FUNCTION]], [[SEARCH, FUNCTION]]])('OpenAI is sent it as it came, with %j', async (tools) => {
  const { post, upstream } = setup(['openai'])
  const response = await post('/v1/responses', ask({ tools }))
  expect(response.status).toBe(200)
  expect((await response.json()).max_tool_calls).toBe(2)
  expect(upstream.calls[0].path).toBe('/v1/responses')
  expect(upstream.calls[0].body.max_tool_calls).toBe(2)
})

test('Anthropic is sent it as max_uses of its search', async () => {
  const { post, upstream } = setup(['anthropic'])
  expect((await post('/v1/responses', ask())).status).toBe(200)
  expect(upstream.calls[0].body.tools).toMatchObject([{ type: 'web_search_20250305', max_uses: 2 }])
})

test('a target that cannot keep the limit is passed over for one that can', async () => {
  const { post, upstream, logs } = setup(['gemini', 'anthropic'])
  expect((await post('/v1/responses', ask())).status).toBe(200)
  expect(upstream.calls).toHaveLength(1)
  expect(logs[0]).toMatchObject({ vendor: 'anthropic', failoverCount: 0 })
})

test.each<[Vendor, object[]]>([
  ['gemini', [SEARCH]],
  // max_uses is a limit per tool, and this one is for both together.
  ['anthropic', [SEARCH, { type: 'web_search_preview' }]]
])('%s alone with %j is a 400 that names it', async (vendor, tools) => {
  const { post, upstream } = setup([vendor])
  const response = await post('/v1/responses', ask({ tools }))
  expect(response.status).toBe(400)
  expect((await response.json()).error.message).toContain('max_tool_calls')
  expect(upstream.calls).toHaveLength(0)
})

test('functions are run by the client and do not count, so there is nothing to refuse', async () => {
  const { post, upstream } = setup(['anthropic'])
  expect((await post('/v1/responses', ask({ tools: [FUNCTION] }))).status).toBe(200)
  expect(upstream.calls).toHaveLength(1)
})
