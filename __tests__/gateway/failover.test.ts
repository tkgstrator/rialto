import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { type AccountStore, createAccountPool } from '@/core/account-pool'
import { type CanonicalStreamEvent, type CanonicalUsage, GatewayError } from '@/core/ir'
import { type ChatExecutor, redactMessage, toUpstreamError } from '@/gateway/sdk'
import type { Vendor } from '@/generated/prisma/client'
import { account, createGateway, openaiTextJson, openaiTextStream, readSse, route, startUpstream } from './helpers'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

const CHAT = { model: 'gpt', messages: [{ role: 'user', content: 'Hi' }] }
const TOOLS = [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }]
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

// ------------------------------------------- with a scripted executor

const USAGE: CanonicalUsage = {
  inputTokens: 3,
  outputTokens: 2,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0
}
const FINISH: CanonicalStreamEvent = {
  type: 'finish',
  finishReason: { unified: 'stop', raw: undefined },
  usage: USAGE
}
const text = (delta: string): CanonicalStreamEvent => ({ type: 'text-delta', id: 't', delta })
const failed = (code: 'upstream_rate_limited' | 'upstream_error'): CanonicalStreamEvent => ({
  type: 'error',
  error: new GatewayError(code, 'Failed')
})

const scripted =
  (scripts: Record<string, CanonicalStreamEvent[]>, seen: string[] = []): ChatExecutor =>
  async ({ account: { id } }) => {
    seen.push(id)
    return (async function* () {
      yield* scripts[id]
    })()
  }

const setupScripted = (scripts: Record<string, CanonicalStreamEvent[]>, vendor: Vendor = 'openai') => {
  const seen: string[] = []
  const executor = scripted(scripts, seen)
  const gateway = createGateway({
    accounts: Object.keys(scripts).map((id, priority) => account(id, vendor, { priority })),
    routes: [route('gpt', [{ vendor, upstreamModel: 'm' }])],
    deps: { chatExecutor: executor, cliExecutor: executor }
  })
  return { ...gateway, seen }
}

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

describe('which targets are used', () => {
  test('tools need an API key target, even when a CLI one comes first', async () => {
    const seen: string[] = []
    const executor = scripted({ cli: [text('cli'), FINISH], api: [text('api'), FINISH] }, seen)
    const { post } = createGateway({
      accounts: [account('cli', 'codex_cli'), account('api', 'openai')],
      routes: [
        route('gpt', [
          { vendor: 'codex_cli', upstreamModel: 'm' },
          { vendor: 'openai', upstreamModel: 'm' }
        ])
      ],
      deps: { chatExecutor: executor, cliExecutor: executor }
    })
    await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    await (await post('/v1/chat/completions', { ...CHAT, stream: true, tools: TOOLS })).text()
    expect(seen).toEqual(['cli', 'api'])
  })

  test('tools with nothing but CLI targets are refused', async () => {
    const { post, seen } = setupScripted({ cli: [text('no'), FINISH] }, 'claude_cli')
    const response = await post('/v1/chat/completions', { ...CHAT, tools: TOOLS })
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toBe(
      'Tools are not supported on CLI harness targets; configure an API key target for this model.'
    )
    expect(seen).toEqual([])
  })

  test('targets by priority, then the next vendor when one is out of accounts', async () => {
    const seen: string[] = []
    const { post, logs } = createGateway({
      accounts: [account('a', 'openai'), account('b', 'anthropic'), account('pinned', 'anthropic', { priority: 999 })],
      routes: [
        route('gpt', [
          { vendor: 'anthropic', upstreamModel: 'second', priority: 20, accountId: 'pinned' },
          { vendor: 'openai', upstreamModel: 'first', priority: 10 },
          { vendor: 'gemini', upstreamModel: 'off', priority: 1, enabled: false }
        ])
      ],
      deps: { chatExecutor: scripted({ a: [failed('upstream_error')], pinned: [text('ok'), FINISH] }, seen) }
    })
    await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    expect(seen).toEqual(['a', 'pinned'])
    expect(logs[0]).toMatchObject({ vendor: 'anthropic', upstreamModel: 'second', failoverCount: 1 })
  })

  test('a vendor prefix narrows a route, or names a model without one', async () => {
    const seen: string[] = []
    const { post, logs } = createGateway({
      accounts: [account('a', 'openai'), account('b', 'anthropic')],
      routes: [
        route('gpt', [
          { vendor: 'openai', upstreamModel: 'x' },
          { vendor: 'anthropic', upstreamModel: 'y' }
        ]),
        route('off', [{ vendor: 'openai', upstreamModel: 'z' }], { enabled: false })
      ],
      deps: { chatExecutor: scripted({ a: [text('a'), FINISH], b: [text('b'), FINISH] }, seen) }
    })
    const ask = (model: string) => post('/v1/chat/completions', { ...CHAT, model, stream: true })
    await (await ask('anthropic/gpt')).text()
    await (await ask('openai/unlisted')).text()
    expect(seen).toEqual(['b', 'a'])
    expect(logs.map(({ upstreamModel }) => upstreamModel)).toEqual(['y', 'unlisted'])
    expect((await ask('openai/off')).status).toBe(404)
    expect((await ask('unlisted')).status).toBe(404)
  })

  test('no account at all is a 503', async () => {
    const { post, logs } = createGateway({
      accounts: [],
      routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])]
    })
    expect((await post('/v1/chat/completions', CHAT)).status).toBe(503)
    expect(logs[0]).toMatchObject({ accountId: null, errorCode: 'no_account_available' })
  })

  test('multimodal inputs and tool history skip CLI targets to API-key targets', async () => {
    const seen: string[] = []
    const executor = scripted({ cli: [text('cli'), FINISH], api: [text('api'), FINISH] }, seen)
    const { post } = createGateway({
      accounts: [account('cli', 'codex_cli'), account('api', 'openai')],
      routes: [
        route('gpt', [
          { vendor: 'codex_cli', upstreamModel: 'm' },
          { vendor: 'openai', upstreamModel: 'm' }
        ])
      ],
      deps: { chatExecutor: executor, cliExecutor: executor }
    })
    const imageChat = {
      model: 'gpt',
      stream: true,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }
          ]
        }
      ]
    }
    const toolHistoryChat = {
      model: 'gpt',
      stream: true,
      messages: [
        { role: 'user', content: 'Hi' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } }]
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'done' }
      ]
    }
    await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    await (await post('/v1/chat/completions', imageChat)).text()
    await (await post('/v1/chat/completions', toolHistoryChat)).text()
    expect(seen).toEqual(['cli', 'api', 'api'])
  })

  test('multimodal inputs on a CLI-only route are refused with 400', async () => {
    const { post, seen } = setupScripted({ cli: [text('no'), FINISH] }, 'claude_cli')
    const response = await post('/v1/chat/completions', {
      model: 'gpt',
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }]
        }
      ]
    })
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toContain('Multimodal inputs and tool history')
    expect(seen).toEqual([])
  })

  test('404 model_not_found skips to the next target without penalizing the account', async () => {
    const seen: string[] = []
    const upstream = startUpstream(({ headers }) => {
      const auth = headers.get('authorization')
      if (auth === 'Bearer secret-of-openai-1') {
        seen.push('openai-1')
        return Response.json(
          { error: { message: 'The model missing does not exist', type: 'not_found' } },
          { status: 404 }
        )
      }
      if (auth === 'Bearer secret-of-openai-2') {
        seen.push('openai-2')
        return Response.json(
          { error: { message: 'The model missing does not exist', type: 'not_found' } },
          { status: 404 }
        )
      }
      seen.push('compat-1')
      return Response.json({
        id: 'c',
        object: 'chat.completion',
        created: 1,
        model: 'fallback-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'from fallback' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 }
      })
    })
    running.push(upstream)
    const baseUrl = `${upstream.url}/v1`
    const { post, rows, logs } = createGateway({
      accounts: [
        account('openai-1', 'openai', { baseUrl, priority: 1 }),
        account('openai-2', 'openai', { baseUrl, priority: 2 }),
        account('compat-1', 'openai_compat', { baseUrl, priority: 1 })
      ],
      routes: [
        route('gpt', [
          { vendor: 'openai', upstreamModel: 'missing', priority: 1 },
          { vendor: 'openai_compat', upstreamModel: 'fallback-model', priority: 2 }
        ])
      ]
    })
    const response = await post('/v1/chat/completions', CHAT)
    expect(response.status).toBe(200)
    expect((await response.json()).choices[0].message.content).toBe('from fallback')
    // Skipped directly from openai target to openai_compat without wasting a 404 on openai-2.
    expect(seen).toEqual(['openai-1', 'compat-1'])
    expect(rows.get('openai-1')).toMatchObject({ authStatus: 'live', cooldownUntil: null })
    expect(logs[0]).toMatchObject({ accountId: 'compat-1', vendor: 'openai_compat', failoverCount: 1, status: 200 })
  })

  test('strips leading models/ prefix when resolving routes', async () => {
    const seen: string[] = []
    const { post } = createGateway({
      accounts: [account('a', 'openai')],
      routes: [route('gemini-pro', [{ vendor: 'openai', upstreamModel: 'x' }])],
      deps: { chatExecutor: scripted({ a: [text('ok'), FINISH] }, seen) }
    })
    const response = await post('/v1/chat/completions', {
      model: 'models/gemini-pro',
      stream: true,
      messages: CHAT.messages
    })
    expect(response.status).toBe(200)
    expect(seen).toEqual(['a'])
  })
})

describe('error redaction and 400 failover classification', () => {
  test('redacts Bearer tokens, sk- keys, AIza keys, and api_key pairs', () => {
    const raw =
      'Failed for Bearer eyJhbGci.eyJzdWI.sig123 with sk-ant-api03-secret123456, AIzaSyD1234567890abc, api_key=my_secret_val, x-api-key: topsecret99 at https://api.example.com/v1?key=leak'
    const cleaned = redactMessage(raw)
    expect(cleaned).not.toContain('eyJhbGci')
    expect(cleaned).not.toContain('sk-ant-api03')
    expect(cleaned).not.toContain('AIzaSyD')
    expect(cleaned).not.toContain('my_secret_val')
    expect(cleaned).not.toContain('topsecret99')
    expect(cleaned).not.toContain('https://api.example.com')

    const err = toUpstreamError(
      Object.assign(new Error('Invalid request with Bearer my-bearer-secret and sk-proj-987654321'), { status: 400 })
    )
    expect(err.code).toBe('invalid_request')
    expect(err.message).not.toContain('my-bearer-secret')
    expect(err.message).not.toContain('sk-proj-987654321')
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
