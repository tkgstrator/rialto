/** What happens around a stream: silence, and a client that leaves. */
import { describe, expect, spyOn, test } from 'bun:test'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import { type CanonicalStreamEvent, GatewayError } from '@/core/ir'
import type { ChatExecutor } from '@/gateway/sdk'
import { createSdkChatExecutor, isStream } from '@/gateway/sdk'
import { account, createGateway, readSse, route } from './helpers'
import { CHAT, FINISH, text } from './scripted'

/** An upstream that says one thing and then nothing until released. */
const createSilentUpstream = () => {
  const state = { closed: 0, release: (): void => undefined }
  const released = new Promise<void>((resolve) => {
    state.release = resolve
  })
  const executor: ChatExecutor = async () => {
    const step = { at: 0 }
    const events: AsyncIterableIterator<CanonicalStreamEvent> = {
      [Symbol.asyncIterator]: () => events,
      next: async () => {
        step.at += 1
        if (step.at === 1) return { done: false, value: text('thinking') }
        if (step.at === 2) {
          await released
          return { done: false, value: FINISH }
        }
        return { done: true, value: undefined }
      },
      return: async () => {
        state.closed += 1
        return { done: true, value: undefined }
      }
    }
    return events
  }
  return { state, executor }
}

const setup = (chatExecutor: ChatExecutor, keepAliveMs?: number) =>
  createGateway({
    accounts: [account('a', 'openai')],
    routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])],
    deps: { chatExecutor },
    keepAliveMs
  })

const readerOf = (response: Response): ReadableStreamDefaultReader<Uint8Array> => {
  if (response.body === null) throw new Error('the response has no body')
  return response.body.getReader()
}

const settlesSoon = (work: Promise<unknown>): Promise<string> =>
  Promise.race([work.then(() => 'settled'), Bun.sleep(500).then(() => 'stuck')])

const SURFACES: [string, object][] = [
  ['/v1/chat/completions', { ...CHAT, stream: true }],
  ['/v1/messages', { ...CHAT, stream: true, max_tokens: 9 }],
  ['/v1/responses', { model: 'gpt', input: 'Hi', stream: true }],
  ['/v1beta/models/gpt:streamGenerateContent?alt=sse', { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }],
  ['/v1beta/models/gpt:streamGenerateContent', { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }]
]

describe('a client that leaves by cancelling the body', () => {
  test.each(SURFACES)('%s: before reading anything', async (path, body) => {
    const { state, executor } = createSilentUpstream()
    const { post, logs, rows } = setup(executor)
    const response = await post(path, body)
    expect(await settlesSoon(readerOf(response).cancel())).toBe('settled')
    expect(state.closed).toBe(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 499, errorCode: null })
    expect(rows.get('a')?.cooldownUntil).toBeNull()
  })

  test('while the upstream is silent: it is closed without waiting for its next word', async () => {
    const { state, executor } = createSilentUpstream()
    const { post, logs } = setup(executor)
    const reader = readerOf(await post('/v1/chat/completions', { ...CHAT, stream: true }))
    await reader.read()
    // The next read is under way, and only the upstream could finish it.
    const pending = reader.read().catch(() => undefined)
    await Bun.sleep(5)
    expect(await settlesSoon(reader.cancel())).toBe('settled')
    expect(state.closed).toBeGreaterThanOrEqual(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 499 })
    state.release()
    await pending
    await Bun.sleep(5)
    expect(logs).toHaveLength(1)
  })

  test('the vendor SDK’s request is aborted and its watchdog stopped', async () => {
    const signals: AbortSignal[] = []
    const executor = createSdkChatExecutor(() => ({
      specificationVersion: 'v4',
      provider: 'fake',
      modelId: 'm',
      supportedUrls: {},
      doGenerate: () => Promise.reject(new Error('not used')),
      doStream: async ({ abortSignal }) => {
        if (abortSignal !== undefined) signals.push(abortSignal)
        return {
          stream: new ReadableStream({
            start: (controller) => {
              controller.enqueue({ type: 'text-start', id: 't' })
              controller.enqueue({ type: 'text-delta', id: 't', delta: 'x' })
            }
          })
        }
      }
    }))
    const TEN_MINUTES = 600_000
    const timers = spyOn(globalThis, 'setTimeout')
    const cleared = spyOn(globalThis, 'clearTimeout')
    const { post } = setup(executor)
    const response = await post('/v1/chat/completions', { ...CHAT, stream: true })
    await readerOf(response).cancel()
    const watchdogs = timers.mock.results.filter((_, index) => timers.mock.calls[index][1] === TEN_MINUTES)
    const stopped = new Set<unknown>(cleared.mock.calls.map(([timer]) => timer))
    timers.mockRestore()
    cleared.mockRestore()
    expect(signals).toHaveLength(1)
    expect(signals[0].aborted).toBe(true)
    expect(watchdogs.length).toBeGreaterThan(0)
    expect(watchdogs.every(({ value }) => stopped.has(value))).toBe(true)
  })
})

test('the watchdog lets go of the client’s signal, however the request ends', async () => {
  const { signal } = new AbortController()
  const watched: unknown[] = []
  spyOn(signal, 'addEventListener').mockImplementation(
    (_type: string, listener: unknown) => void watched.push(listener)
  )
  spyOn(signal, 'removeEventListener').mockImplementation((_type: string, listener: unknown) => {
    if (watched.includes(listener)) watched.splice(watched.indexOf(listener), 1)
  })
  const run = (doStream: LanguageModelV4['doStream']) =>
    createSdkChatExecutor(() => ({
      specificationVersion: 'v4',
      provider: 'fake',
      modelId: 'm',
      supportedUrls: {},
      doGenerate: () => Promise.reject(new Error('not used')),
      doStream
    }))({
      account: account('a', 'openai'),
      upstreamModel: 'm',
      request: { surface: 'openai-chat', model: 'gpt', stream: true, messages: [] },
      signal
    })
  await expect(run(() => Promise.reject(new Error('no')))).rejects.toThrow()
  expect(watched).toEqual([])
  const answer = await run(async () => ({ stream: new ReadableStream({ start: (controller) => controller.close() }) }))
  expect(watched).toHaveLength(1)
  if (isStream(answer)) await Array.fromAsync(answer)
  expect(watched).toEqual([])
})

describe('silence', () => {
  const KEEP_ALIVE = ': keepalive\n\n'
  const decoder = new TextDecoder()

  test('is filled with comments, and the answer is complete afterwards', async () => {
    const { state, executor } = createSilentUpstream()
    const { post, logs } = setup(executor, 10)
    const reader = readerOf(await post('/v1/chat/completions', { ...CHAT, stream: true }))
    const chunks: string[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(decoder.decode(value))
      if (chunks.filter((chunk) => chunk === KEEP_ALIVE).length === 3) state.release()
    }
    expect(chunks.filter((chunk) => chunk === KEEP_ALIVE).length).toBeGreaterThanOrEqual(3)
    const answer = chunks.filter((chunk) => chunk !== KEEP_ALIVE).join('')
    expect(answer).toContain('thinking')
    expect(answer.endsWith('data: [DONE]\n\n')).toBe(true)
    expect(answer).not.toContain('keepalive')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 200 })
  })

  test('a stream that keeps talking gets none', async () => {
    const executor: ChatExecutor = async () =>
      (async function* () {
        yield text('a')
        yield text('b')
        yield FINISH
      })()
    const { post } = setup(executor, 1_000)
    const body = await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    expect(body).not.toContain('keepalive')
  })

  test('a JSON array stays valid JSON', async () => {
    const { state, executor } = createSilentUpstream()
    const { post } = setup(executor, 5)
    const [path, body] = SURFACES[4]
    const response = await post(path, body)
    setTimeout(state.release, 40)
    expect((await response.json()).length).toBeGreaterThan(0)
  })
})

/** An upstream that thinks before its first word, for as long as it is told to. */
const createThinkingUpstream = () => {
  const signals: AbortSignal[] = []
  const state = { signals, answer: (): void => undefined, fail: (_: Error): void => undefined }
  const thought = new Promise<void>((resolve, reject) => {
    state.answer = resolve
    state.fail = reject
  })
  const executor: ChatExecutor = async ({ signal }) => {
    state.signals.push(signal)
    await Promise.race([
      thought,
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    ])
    return (async function* () {
      yield text('thought it over')
      yield FINISH
    })()
  }
  return { state, executor }
}

const setupThinking = (graceMs: number) => {
  const { state, executor } = createThinkingUpstream()
  const gateway = createGateway({
    accounts: [account('a', 'openai')],
    routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])],
    deps: { chatExecutor: executor },
    keepAliveMs: 10,
    graceMs
  })
  /** Fails, rather than hangs, when the headers wait for the model. */
  const begin = async (path: string, body: object): Promise<Response> => {
    const response = await Promise.race([gateway.post(path, body), Bun.sleep(1_000)])
    if (response === undefined) throw new Error('no headers while the model was thinking')
    return response
  }
  return { ...gateway, state, begin }
}

describe('silence before the first word', () => {
  const KEEP_ALIVE = ': keepalive\n\n'
  const SSE_SURFACES = SURFACES.slice(0, 4)
  const decoder = new TextDecoder()

  test.each(SSE_SURFACES)('%s: comments arrive ahead of the answer, which is complete', async (path, body) => {
    const { begin, state, logs } = setupThinking(10)
    const response = await begin(path, body)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toStartWith('text/event-stream')
    const reader = readerOf(response)
    for (const _ of [1, 2, 3]) expect(decoder.decode((await reader.read()).value)).toBe(KEEP_ALIVE)
    expect(logs).toEqual([])
    state.answer()
    const chunks: string[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(decoder.decode(value))
    }
    const answer = chunks.join('')
    expect(answer).toContain('thought it over')
    expect(answer).not.toContain('error":{')
    expect(state.signals).toHaveLength(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 200, inputTokens: 3, outputTokens: 2 })
  })

  const ERRORS: [string, object, object][] = [
    [...SSE_SURFACES[0], { error: { code: 'upstream_rate_limited', type: 'rate_limit_error' } }],
    [...SSE_SURFACES[1], { type: 'error', error: { type: 'rate_limit_error' } }],
    [...SSE_SURFACES[2], { type: 'response.failed' }],
    [...SSE_SURFACES[3], { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }]
  ]
  test.each(ERRORS)('%s: a failure after that is the stream’s last event', async (path, body, shown) => {
    const { begin, state, logs, rows } = setupThinking(10)
    const response = await begin(path, body)
    state.fail(new GatewayError('upstream_rate_limited', 'Over the limit'))
    const frames = (await readSse(response)).filter(({ data }) => data !== null)
    expect(response.status).toBe(200)
    expect(frames.at(-1)?.data).toMatchObject(shown)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 429, errorCode: 'upstream_rate_limited' })
    expect(rows.get('a')?.cooldownUntil).not.toBeNull()
  })

  test.each(SSE_SURFACES)('%s: a client that leaves meanwhile ends the upstream request', async (path, body) => {
    const { begin, state, logs, rows } = setupThinking(10)
    const reader = readerOf(await begin(path, body))
    await reader.read()
    expect(state.signals[0].aborted).toBe(false)
    expect(await settlesSoon(reader.cancel())).toBe('settled')
    expect(state.signals[0].aborted).toBe(true)
    await Bun.sleep(5)
    expect(state.signals).toHaveLength(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 499, errorCode: null })
    expect(rows.get('a')?.cooldownUntil).toBeNull()
  })

  // Bun keeps the headers to itself until the body has a first byte.
  test('over a real connection the headers do not wait for the model', async () => {
    const { app, state } = setupThinking(10)
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch })
    try {
      const response = await fetch(`${server.url}v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...CHAT, stream: true }),
        signal: AbortSignal.timeout(1_000)
      })
      expect(response.status).toBe(200)
      state.answer()
      const body = await response.text()
      expect(body).toStartWith(KEEP_ALIVE)
      expect(body).toEndWith('data: [DONE]\n\n')
    } finally {
      await server.stop(true)
    }
  })

  test('a failure within the grace period keeps its own status', async () => {
    const { post, state } = setupThinking(1_000)
    const pending = post('/v1/chat/completions', { ...CHAT, stream: true })
    state.fail(new GatewayError('upstream_rate_limited', 'Over the limit'))
    const response = await pending
    expect(response.status).toBe(429)
    expect(response.headers.get('content-type')).toStartWith('application/json')
  })

  test('an answer within it starts with the answer', async () => {
    const { post, state } = setupThinking(1_000)
    const pending = post('/v1/chat/completions', { ...CHAT, stream: true })
    state.answer()
    expect(await (await pending).text()).toStartWith('data: ')
  })

  test('answers that are JSON still wait for the model, and its status', async () => {
    const { post, state } = setupThinking(5)
    const [path, body] = SURFACES[4]
    const pending = [post('/v1/chat/completions', CHAT), post(path, body)]
    await Bun.sleep(30)
    state.fail(new GatewayError('upstream_rate_limited', 'Over the limit'))
    expect((await Promise.all(pending)).map(({ status }) => status)).toEqual([429, 429])
  })
})
