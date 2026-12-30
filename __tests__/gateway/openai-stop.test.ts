/** Stop sequences reach OpenAI, which takes them on Chat Completions only. */
import { afterEach, describe, expect, test } from 'bun:test'
import { account, createGateway, openaiTextJson, route, sseResponse, startUpstream } from './helpers'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

const USAGE = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }

const chatJson = (): Response =>
  Response.json({
    id: 'c',
    object: 'chat.completion',
    created: 1,
    model: 'gpt-4.1',
    choices: [{ index: 0, message: { role: 'assistant', content: 'One' }, finish_reason: 'stop' }],
    usage: USAGE
  })

const chatStream = (): Response => {
  const chunk = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1' }
  return sseResponse([
    { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'One' }, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { ...chunk, choices: [], usage: USAGE }
  ])
}

const setup = () => {
  const upstream = startUpstream(({ path, body }) => {
    if (path.endsWith('/responses')) return openaiTextJson('One')
    return body.stream === true ? chatStream() : chatJson()
  })
  running.push(upstream)
  const gateway = createGateway({
    accounts: [account('o', 'openai', { baseUrl: `${upstream.url}/v1` })],
    routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'gpt-4.1' }])]
  })
  return { ...gateway, upstream }
}

const MESSAGES = [{ role: 'user', content: 'Count' }]

describe.each([true, false])('with stream: %p', (stream) => {
  test.each<[string, object]>([
    ['/v1/chat/completions', { stop: ['END', 'FIN'] }],
    ['/v1/messages', { max_tokens: 64, stop_sequences: ['END', 'FIN'] }]
  ])('%s: `stop` is in the request to /chat/completions', async (path, terms) => {
    const { post, upstream, logs } = setup()
    const response = await post(path, { model: 'gpt', messages: MESSAGES, stream, ...terms })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('One')
    expect(upstream.calls).toHaveLength(1)
    expect(upstream.calls[0].path).toBe('/v1/chat/completions')
    expect(upstream.calls[0].body).toMatchObject({ model: 'gpt-4.1', stop: ['END', 'FIN'], store: false })
    expect(logs[0]).toMatchObject({ status: 200, inputTokens: 3, outputTokens: 2 })
  })
})

test.each([{}, { stop: [] }])('with %j it is still the Responses API', async (terms) => {
  const { post, upstream } = setup()
  expect((await post('/v1/chat/completions', { model: 'gpt', messages: MESSAGES, ...terms })).status).toBe(200)
  expect(upstream.calls.map(({ path }) => path)).toEqual(['/v1/responses'])
})

test('a built-in tool, which Chat Completions would drop, is refused by name', async () => {
  const { post, upstream } = setup()
  const response = await post('/v1/messages', {
    model: 'gpt',
    max_tokens: 64,
    messages: MESSAGES,
    stop_sequences: ['END'],
    tools: [{ type: 'web_search_20250305', name: 'web_search' }]
  })
  expect(response.status).toBe(400)
  expect((await response.json()).error.message).toContain('Stop sequences')
  expect(upstream.calls).toHaveLength(0)
})
