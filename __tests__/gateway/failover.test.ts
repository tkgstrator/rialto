import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { type AccountStore, createAccountPool } from '@/core/account-pool'
import { GatewayError, QueueSaturatedError } from '@/core/ir'
import { type ChatExecutor, redactMessage, toUpstreamError } from '@/gateway/sdk'
import dayjs from '@/lib/dayjs'
import { googleKey, jwt, sk } from '../synthetic-secrets'
import { account, createGateway, openaiTextJson, openaiTextStream, readSse, route, startUpstream } from './helpers'
import { CHAT, FINISH, failed, setupScripted, text, USAGE } from './scripted'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

const refusal = (status: number, headers: Record<string, string> = {}): Response =>
  Response.json({ error: { message: 'Refused', type: 'error', code: null } }, { status, headers })

/** Two OpenAI accounts; `first` is what account 1 answers. */
const setupTwo = (first: () => Response, second: () => Response) => {
  const upstream = startUpstream(({ headers }) =>
    headers.get('authorization') === 'Bearer secret-of-one' ? first() : second()
  )
  running.push(upstream)
  const baseUrl = `${upstream.url}/v1`
  const gateway = createGateway({
    accounts: [account('one', 'openai', { baseUrl, priority: 1 }), account('two', 'openai', { baseUrl, priority: 2 })],
    routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'gpt-6.3-astra' }])]
  })
  return { ...gateway, upstream }
}

describe('two accounts, the first of which fails', () => {
  test('429: answers from the second at once and rests the first', async () => {
    const { post, logs, rows, upstream } = setupTwo(
      () => refusal(429, { 'retry-after': '120' }),
      () => openaiTextJson('Hello')
    )
    const timers = spyOn(globalThis, 'setTimeout')
    const startedAt = performance.now()
    const response = await post('/v1/chat/completions', CHAT)
    const elapsedMs = performance.now() - startedAt
    // retry-after must become a cooldown, never a wait.
    const waits = timers.mock.calls.map(([, ms]) => ms).filter((ms) => ms !== undefined && ms >= 100 && ms <= 300_000)
    timers.mockRestore()

    expect(response.status).toBe(200)
    expect((await response.json()).choices[0].message.content).toBe('Hello')
    expect(waits).toEqual([])
    expect(elapsedMs).toBeLessThan(1_000)
    expect(upstream.calls).toHaveLength(2)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ accountId: 'two', failoverCount: 1, status: 200 })
    const cooldownUntil = rows.get('one')?.cooldownUntil
    expect(cooldownUntil?.getTime()).toBeGreaterThan(Date.now() + 100_000)

    await post('/v1/chat/completions', CHAT)
    expect(upstream.calls).toHaveLength(3)
    expect(logs[1]).toMatchObject({ accountId: 'two', failoverCount: 0 })
  })

  test('401: marks the first as needing a new credential', async () => {
    const { post, logs, rows } = setupTwo(
      () => refusal(401),
      () => openaiTextJson('Hello')
    )
    expect((await post('/v1/chat/completions', CHAT)).status).toBe(200)
    expect(logs[0]).toMatchObject({ accountId: 'two', failoverCount: 1 })
    expect(rows.get('one')).toMatchObject({ authStatus: 'invalid', authError: 'Refused' })
  })

  test('403: tries the second without holding it against the first', async () => {
    const { post, logs, rows } = setupTwo(
      () => refusal(403),
      () => openaiTextJson('Hello')
    )
    expect((await post('/v1/chat/completions', CHAT)).status).toBe(200)
    expect(logs[0]).toMatchObject({ accountId: 'two', failoverCount: 1 })
    expect(rows.get('one')).toMatchObject({ authStatus: 'live', cooldownUntil: null })
  })

  test('400: the request is wrong, so nobody else is asked', async () => {
    const { post, upstream, logs } = setupTwo(
      () => refusal(400),
      () => openaiTextJson('Hello')
    )
    const response = await post('/v1/chat/completions', CHAT)
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toBe('Refused')
    expect(upstream.calls).toHaveLength(1)
    expect(logs[0]).toMatchObject({ accountId: 'one', status: 400, errorCode: 'invalid_request' })
  })

  test('both over their limit: 429 with the wait, in the caller’s envelope', async () => {
    const { post, logs } = setupTwo(
      () => refusal(429, { 'retry-after': '5' }),
      () => refusal(429, { 'retry-after': '7' })
    )
    const response = await post('/v1/chat/completions', CHAT)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('7')
    expect((await response.json()).error.type).toBe('rate_limit_error')
    expect(logs[0]).toMatchObject({ failoverCount: 1, status: 429, errorCode: 'upstream_rate_limited' })
  })

  test('streaming: a refusal before the first token is invisible to the client', async () => {
    const { post, logs } = setupTwo(
      () => refusal(429),
      () => openaiTextStream(['Hel', 'lo'])
    )
    const frames = await readSse(await post('/v1/chat/completions', { ...CHAT, stream: true }))
    const text = frames.map(({ data }) => (data === '[DONE]' ? '' : data.choices[0].delta.content)).join('')
    expect(text).toBe('Hello')
    expect(logs[0]).toMatchObject({ accountId: 'two', failoverCount: 1, status: 200 })
  })
})

describe('where a stream commits', () => {
  test('announcements and an error event before any output still fail over', async () => {
    const { post, seen } = setupScripted({
      a: [{ type: 'response-metadata', id: 'x' }, { type: 'text-start', id: 't' }, failed('upstream_rate_limited')],
      b: [text('ok'), FINISH]
    })
    const body = await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    expect(seen).toEqual(['a', 'b'])
    expect(body).toContain('"ok"')
    expect(body).not.toContain('error')
  })

  test('a stream that ends without output fails over too', async () => {
    const { post, seen } = setupScripted({ a: [], b: [text('ok'), FINISH] })
    expect((await post('/v1/chat/completions', { ...CHAT, stream: true })).status).toBe(200)
    expect(seen).toEqual(['a', 'b'])
  })

  test('after the first output the error goes to the client, and the account rests', async () => {
    const { post, seen, logs, rows } = setupScripted({
      a: [text('par'), failed('upstream_rate_limited')],
      b: [text('ok'), FINISH]
    })
    const frames = await readSse(await post('/v1/chat/completions', { ...CHAT, stream: true }))
    expect(seen).toEqual(['a'])
    expect(frames.at(-1)?.data.error.code).toBe('upstream_rate_limited')
    expect(logs[0]).toMatchObject({ accountId: 'a', status: 200, errorCode: 'upstream_rate_limited' })
    expect(rows.get('a')?.cooldownUntil).not.toBeNull()
  })

  test('a client that leaves is logged once, and does not cost the account', async () => {
    const { app, logs, rows } = setupScripted({ a: [text('one'), text('two'), text('three'), FINISH] })
    const client = new AbortController()
    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...CHAT, stream: true }),
      signal: client.signal
    })
    const reader = response.body?.getReader()
    await reader?.read()
    client.abort()
    await reader?.cancel()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 499, errorCode: null })
    expect(rows.get('a')?.cooldownUntil).toBeNull()
  })

  test.each(['interrupted', 'error'] as const)(
    'finish(%s) before first output fails over to the next account',
    async (unified) => {
      const { post, seen, rows } = setupScripted({
        a: [
          { type: 'response-metadata', id: 'x' },
          { type: 'finish', finishReason: { unified, raw: undefined }, usage: USAGE }
        ],
        b: [text('recovered'), FINISH]
      })
      const response = await post('/v1/chat/completions', { ...CHAT, stream: true })
      const body = await response.text()
      expect(response.status).toBe(200)
      expect(seen).toEqual(['a', 'b'])
      expect(body).toContain('"recovered"')
      expect(body).not.toContain('upstream_error')
      expect(rows.get('a')?.cooldownUntil).not.toBeNull()
    }
  )

  test.each(['interrupted', 'error'] as const)(
    'finish(%s) after first output emits a stream error and logs upstream_error',
    async (unified) => {
      const { post, seen, logs, rows } = setupScripted({
        a: [text('partial'), { type: 'finish', finishReason: { unified, raw: undefined }, usage: USAGE }],
        b: [text('unused'), FINISH]
      })
      const frames = await readSse(
        await post('/v1/messages', { model: 'gpt', max_tokens: 64, stream: true, messages: CHAT.messages })
      )
      expect(seen).toEqual(['a'])
      expect(frames.at(-1)).toMatchObject({ event: 'error', data: { type: 'error', error: { type: 'api_error' } } })
      expect(frames.some(({ event }) => event === 'message_stop')).toBe(false)
      expect(logs[0]).toMatchObject({ accountId: 'a', status: 200, errorCode: 'upstream_error' })
      expect(rows.get('a')?.cooldownUntil).not.toBeNull()
    }
  )
})

test('a full queue at one vendor does not count against the next one', async () => {
  const asked: string[] = []
  const answering: ChatExecutor = async ({ account: { id } }) => {
    asked.push(id)
    if (id === 'crowded') throw new QueueSaturatedError()
    return (async function* () {
      yield text('ok')
      yield FINISH
    })()
  }
  const { post, logs } = createGateway({
    accounts: [
      account('crowded', 'claude_cli'),
      account('resting', 'openai', { cooldownUntil: dayjs().add(1, 'minute').toDate() }),
      account('healthy', 'openai')
    ],
    routes: [
      route('gpt', [
        { vendor: 'claude_cli', upstreamModel: 'opus' },
        // Nobody can be asked here, so the last failure is still the queue's.
        { vendor: 'openai', upstreamModel: 'm', accountId: 'resting' },
        { vendor: 'openai', upstreamModel: 'm', accountId: 'healthy' }
      ])
    ],
    deps: { chatExecutor: answering, cliExecutor: answering }
  })
  const response = await post('/v1/chat/completions', { ...CHAT, stream: true })
  expect(response.status).toBe(200)
  expect(await response.text()).toContain('"ok"')
  expect(asked).toEqual(['crowded', 'healthy'])
  expect(logs).toHaveLength(1)
  expect(logs[0]).toMatchObject({ accountId: 'healthy', status: 200, failoverCount: 1 })
})

describe('error redaction and 400 failover classification', () => {
  test('redacts Bearer tokens, sk- keys, AIza keys, and api_key pairs', () => {
    const bearer = jwt('eyJhbGci', 'eyJzdWI', 'sig123')
    const pairs = [['api_key', 'my_secret_val'].join('='), ['x-api-key', 'topsecret99'].join(': ')].join(', ')
    const raw = `Failed for Bearer ${bearer} with ${sk('ant', 'api03', 'secret123456')}, ${googleKey('SyD1234567890abc')}, ${pairs} at https://api.example.com/v1?key=leak`
    const cleaned = redactMessage(raw)
    expect(cleaned).not.toContain('eyJhbGci')
    expect(cleaned).not.toContain(sk('ant', 'api03'))
    expect(cleaned).not.toContain(googleKey('SyD'))
    expect(cleaned).not.toContain('my_secret_val')
    expect(cleaned).not.toContain('topsecret99')
    expect(cleaned).not.toContain('https://api.example.com')

    const err = toUpstreamError(
      Object.assign(new Error(`Invalid request with Bearer my-bearer-secret and ${sk('proj', '987654321')}`), {
        status: 400
      })
    )
    expect(err.code).toBe('invalid_request')
    expect(err.message).not.toContain('my-bearer-secret')
    expect(err.message).not.toContain(sk('proj', '987654321'))
  })

  test('400 API key not valid and invalid_api_key trigger auth failover', async () => {
    const { post, logs, rows } = setupTwo(
      () =>
        Response.json(
          { error: { message: 'API key not valid. Please pass a valid API key.', code: 'invalid_api_key' } },
          { status: 400 }
        ),
      () => openaiTextJson('Recovered')
    )
    const response = await post('/v1/chat/completions', CHAT)
    expect(response.status).toBe(200)
    expect((await response.json()).choices[0].message.content).toBe('Recovered')
    expect(logs[0]).toMatchObject({ accountId: 'two', failoverCount: 1 })
    expect(rows.get('one')?.authStatus).toBe('invalid')
  })

  test('400 credit balance is too low triggers rate-limit cooldown failover', async () => {
    const { post, logs, rows } = setupTwo(
      () =>
        Response.json(
          { error: { message: 'Your credit balance is too low to access the API.', type: 'invalid_request_error' } },
          { status: 400 }
        ),
      () => openaiTextJson('Recovered')
    )
    const response = await post('/v1/chat/completions', CHAT)
    expect(response.status).toBe(200)
    expect((await response.json()).choices[0].message.content).toBe('Recovered')
    expect(logs[0]).toMatchObject({ accountId: 'two', failoverCount: 1 })
    expect(rows.get('one')?.cooldownUntil).not.toBeNull()
  })

  test('passes attemptStartedAtMs through applyFailure on pre-commit and mid-stream auth failures', async () => {
    const clock = { nowMs: 10_000 }
    const one = account('one', 'openai', { priority: 1 })
    const two = account('two', 'openai', { priority: 2 })
    const stored = new Map([
      [one.id, one],
      [two.id, two]
    ])
    const store: AccountStore = {
      listEnabled: async (vendor) => [...stored.values()].filter((row) => row.enabled && row.vendor === vendor),
      saveCooldown: async (id, record) => {
        const current = stored.get(id)
        if (current !== undefined) stored.set(id, { ...current, ...record })
      },
      saveInvalid: async (id, record) => {
        const current = stored.get(id)
        if (current !== undefined) stored.set(id, { ...current, ...record, authStatus: 'invalid' })
      }
    }
    const pool = createAccountPool(store, () => clock.nowMs)
    const markInvalidSpy = spyOn(pool, 'markAccountInvalid')

    const executor: ChatExecutor = async ({ account: { id } }) => {
      if (id === 'one') {
        clock.nowMs = 15_000
        await pool.clearAccountCooldown('one')
        throw new GatewayError('upstream_auth_failed', 'Expired credential')
      }
      return (async function* () {
        yield text('ok')
        yield FINISH
      })()
    }

    const { post } = createGateway({
      accounts: [one, two],
      routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])],
      deps: { pool, chatExecutor: executor, now: () => clock.nowMs }
    })

    const res1 = await post('/v1/chat/completions', { ...CHAT, stream: true })
    expect(res1.status).toBe(200)
    expect(markInvalidSpy).toHaveBeenCalledWith('one', 'Expired credential', { attemptStartedAtMs: 10_000 })
    expect(stored.get('one')?.authStatus).toBe('live')

    markInvalidSpy.mockClear()
    clock.nowMs = 20_000

    const streamExecutor: ChatExecutor = async () =>
      (async function* () {
        yield text('partial')
        clock.nowMs = 25_000
        await pool.clearAccountCooldown('one')
        yield { type: 'error', error: new GatewayError('upstream_auth_failed', 'Revoked mid-stream') }
      })()

    const { post: postStream } = createGateway({
      accounts: [one],
      routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])],
      deps: { pool, chatExecutor: streamExecutor, now: () => clock.nowMs }
    })

    const frames = await readSse(await postStream('/v1/chat/completions', { ...CHAT, stream: true }))
    expect(frames.at(-1)?.data.error.code).toBe('upstream_auth_failed')
    expect(markInvalidSpy).toHaveBeenCalledWith('one', 'Revoked mid-stream', { attemptStartedAtMs: 20_000 })
    expect(stored.get('one')?.authStatus).toBe('live')
    markInvalidSpy.mockRestore()
  })
})
