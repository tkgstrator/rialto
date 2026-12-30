/** Who pays for an answer that did not arrive whole. */
import { describe, expect, test } from 'bun:test'
import { createClientAuth } from '@/core/auth'
import { generateAccessToken } from '@/core/crypto'
import { type CanonicalChatResponse, type CanonicalStreamEvent, type CanonicalUsage, GatewayError } from '@/core/ir'
import { createRateLimiter } from '@/core/rate-limit'
import type { ChatExecutor } from '@/gateway/sdk'
import { createServer } from '@/server'
import { account, createGateway, readSse, route, TOKEN } from './helpers'
import { CHAT, FINISH, failed, setupScripted, text, USAGE } from './scripted'

const LONG = 'All work and no play makes a long answer. '.repeat(20)

const openStream = async (app: ReturnType<typeof createGateway>['app'], body: object = CHAT) => {
  const client = new AbortController()
  const response = await app.request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, stream: true }),
    signal: client.signal
  })
  return { client, response }
}

describe('a stream that is cut off', () => {
  test('by the client: the prompt and the output so far count', async () => {
    const { app, logs, recorded } = setupScripted({ a: [text(LONG), text(LONG), text('unread'), FINISH] })
    const { client, response } = await openStream(app)
    await response.body?.getReader().read()
    client.abort()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ accountId: 'a', status: 499, errorCode: null })
    expect(logs[0].inputTokens).toBeGreaterThan(0)
    expect(logs[0].outputTokens).toBeGreaterThan(LONG.length / 5)
    expect(recorded).toHaveLength(1)
    expect(recorded[0].tokens).toBe(Number(logs[0].inputTokens) + Number(logs[0].outputTokens))
  })

  test('by the upstream: likewise, under its error', async () => {
    const { post, logs, recorded } = setupScripted({ a: [text(LONG), failed('upstream_error')] })
    await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    expect(logs[0]).toMatchObject({ status: 200, errorCode: 'upstream_error' })
    expect(logs[0].outputTokens).toBeGreaterThan(LONG.length / 5)
    expect(recorded).toHaveLength(1)
  })

  test('reasoning and tool input count as output, and a tool call only once', async () => {
    const input = JSON.stringify({ text: LONG })
    const { post, logs } = setupScripted({
      a: [
        { type: 'reasoning-delta', id: 'r', delta: LONG },
        { type: 'tool-input-start', id: 'call', toolName: 'f' },
        { type: 'tool-input-delta', id: 'call', delta: input },
        { type: 'tool-call', toolCallId: 'call', toolName: 'f', input },
        failed('upstream_error')
      ]
    })
    await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    const characters = LONG.length + input.length
    expect(logs[0].outputTokens).toBeGreaterThan(characters / 4)
    expect(logs[0].outputTokens).toBeLessThan(characters / 3)
  })

  test('what the upstream reports is preferred to an estimate', async () => {
    const finish: CanonicalStreamEvent = {
      type: 'finish',
      finishReason: { unified: 'error', raw: undefined },
      usage: { ...USAGE, outputTokens: 777 }
    }
    const { post, logs, recorded } = setupScripted({ a: [text('x'), finish] })
    await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    expect(logs[0]).toMatchObject({ errorCode: 'upstream_error', inputTokens: 3, outputTokens: 777 })
    expect(recorded).toEqual([{ tokenId: 'token-1', tokens: 780 }])
  })

  test('before its first word: the upstream had the prompt already', async () => {
    const waiting: ChatExecutor = ({ signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    const { app, logs, recorded, rows } = createGateway({
      accounts: [account('a', 'openai')],
      routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])],
      deps: { chatExecutor: waiting }
    })
    const client = new AbortController()
    const pending = app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt', messages: [{ role: 'user', content: LONG }] }),
      signal: client.signal
    })
    await Bun.sleep(5)
    client.abort()
    await pending
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 499, outputTokens: 0 })
    expect(logs[0].inputTokens).toBeGreaterThan(LONG.length / 5)
    expect(recorded).toHaveLength(1)
    expect(rows.get('a')?.cooldownUntil).toBeNull()
  })

  test('before the upstream was asked at all: nothing was spent', async () => {
    const client = new AbortController()
    const asked: string[] = []
    const { app, logs, recorded } = createGateway({
      accounts: [account('a', 'openai')],
      routes: [],
      deps: {
        chatExecutor: async ({ account: { id }, signal }) => {
          asked.push(id)
          throw signal.reason
        },
        store: {
          findRoute: async () => {
            client.abort()
            return route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])
          },
          listEnabledRoutes: async () => [],
          saveLog: async (entry) => void logs.push(entry)
        }
      }
    })
    await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt', messages: [{ role: 'user', content: LONG }] }),
      signal: client.signal
    })
    expect(asked).toEqual([])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 499, inputTokens: 0, outputTokens: 0 })
    expect(recorded.reduce((sum, { tokens }) => sum + tokens, 0)).toBe(0)
  })
})

test('hanging up on every answer does not get a client past its token limit', async () => {
  const { plaintext, tokenHash } = generateAccessToken()
  const limiter = createRateLimiter()
  const endless: ChatExecutor = async () =>
    (async function* () {
      for (;;) yield text(LONG)
    })()
  const app = createServer({
    clientAuth: createClientAuth({
      store: {
        findByHash: async (hash) => (hash === tokenHash ? { ...TOKEN, tpmLimit: 100 } : null),
        recordUse: async () => undefined
      },
      limiter
    }),
    gateway: {
      limiter,
      chatExecutor: endless,
      store: {
        findRoute: async () => route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }]),
        listEnabledRoutes: async () => [],
        saveLog: async () => undefined
      },
      pool: {
        selectAccountsForVendor: async () => [account('a', 'openai')],
        markAccountCooldown: async () => undefined,
        markAccountInvalid: async () => undefined,
        clearAccountCooldown: async () => undefined,
        evictAccount: () => undefined
      }
    }
  })
  const askAndLeave = async (): Promise<number> => {
    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${plaintext}` },
      body: JSON.stringify({ ...CHAT, stream: true })
    })
    const reader = response.body?.getReader()
    await reader?.read()
    await reader?.cancel()
    return response.status
  }
  expect(await askAndLeave()).toBe(200)
  expect(await askAndLeave()).toBe(429)
})

// ------------------------------------------------------------ blocking

const answer = (unified: 'stop' | 'error' | 'interrupted', usage: CanonicalUsage = USAGE): CanonicalChatResponse => ({
  id: 'x',
  model: 'm',
  createdAtMs: 0,
  content: [{ type: 'text', text: unified }],
  finishReason: { unified, raw: undefined },
  usage,
  warnings: []
})

const setupBlocking = (answers: Record<string, CanonicalChatResponse>) => {
  const seen: string[] = []
  const gateway = createGateway({
    accounts: Object.keys(answers).map((id, priority) => account(id, 'openai', { priority, consecutiveFailures: 2 })),
    routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])],
    deps: {
      chatExecutor: async ({ account: { id } }) => {
        seen.push(id)
        return answers[id]
      }
    }
  })
  return { ...gateway, seen }
}

describe.each(['error', 'interrupted'] as const)('a blocking answer that finished with %p', (unified) => {
  test('is a failure: the next account answers, the first rests and pays its part', async () => {
    const { post, seen, logs, rows } = setupBlocking({ a: answer(unified), b: answer('stop') })
    const response = await post('/v1/chat/completions', CHAT)
    expect(response.status).toBe(200)
    expect((await response.json()).choices[0]).toMatchObject({ finish_reason: 'stop', message: { content: 'stop' } })
    expect(seen).toEqual(['a', 'b'])
    expect(rows.get('a')?.cooldownUntil).not.toBeNull()
    expect(rows.get('a')?.consecutiveFailures).toBe(3)
    expect(logs).toHaveLength(2)
    expect(logs[0]).toMatchObject({
      accountId: 'a',
      status: 502,
      errorCode: 'upstream_error',
      outputTokens: 2,
      isTerminal: false
    })
    expect(logs[1]).toMatchObject({ accountId: 'b', status: 200, failoverCount: 1, isTerminal: true })
  })

  test('is not a 200 when nobody else is left, and is logged once', async () => {
    const { post, logs } = setupBlocking({ a: answer(unified) })
    const response = await post('/v1/chat/completions', CHAT)
    expect(response.status).toBe(502)
    expect((await response.json()).error.code).toBe('upstream_error')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ isTerminal: true, status: 502, outputTokens: 2 })
  })

  test('has one terminal entry when every account was billed and none answered', async () => {
    const { post, logs, recorded } = setupBlocking({ a: answer(unified), b: answer(unified), c: answer(unified) })
    expect((await post('/v1/chat/completions', CHAT)).status).toBe(502)
    expect(logs.map(({ accountId, isTerminal, failoverCount }) => [accountId, isTerminal, failoverCount])).toEqual([
      ['a', false, 0],
      ['b', false, 1],
      ['c', true, 2]
    ])
    expect(recorded.map(({ tokens }) => tokens)).toEqual([5, 5, 5])
  })
})

test('a billed failure before one that cost nothing leaves the request to the last', async () => {
  const { post, logs } = createGateway({
    accounts: [account('a', 'openai', { priority: 1 }), account('b', 'openai', { priority: 2 })],
    routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])],
    deps: {
      chatExecutor: async ({ account: { id } }) => {
        if (id === 'a') return answer('error')
        throw new GatewayError('upstream_rate_limited', 'Failed')
      }
    }
  })
  expect((await post('/v1/chat/completions', CHAT)).status).toBe(429)
  expect(logs.map(({ accountId, isTerminal, status }) => [accountId, isTerminal, status])).toEqual([
    ['a', false, 502],
    ['b', true, 429]
  ])
})

test('a finished stream is billed once, as reported', async () => {
  const { post, logs, recorded } = setupScripted({ a: [text(LONG), FINISH] })
  const frames = await readSse(await post('/v1/chat/completions', { ...CHAT, stream: true }))
  expect(frames.at(-1)?.data).toBe('[DONE]')
  expect(logs).toHaveLength(1)
  expect(logs[0]).toMatchObject({ status: 200, inputTokens: 3, outputTokens: 2 })
  expect(recorded).toEqual([{ tokenId: 'token-1', tokens: 5 }])
})
