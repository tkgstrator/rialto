import { afterEach, describe, expect, test } from 'bun:test'
import type { Vendor } from '@/generated/prisma/client'
import { account, createGateway, readSse, route, startUpstream } from './helpers'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

const setup = (
  vendor: Vendor,
  model: string,
  handler: Parameters<typeof startUpstream>[0],
  timing: { graceMs?: number; keepAliveMs?: number } = {}
) => {
  const upstream = startUpstream(handler)
  running.push(upstream)
  const baseUrl = vendor === 'gemini' ? `${upstream.url}/v1beta` : `${upstream.url}/v1`
  const gateway = createGateway({
    accounts: [account('one', vendor, { baseUrl, priority: 1 }), account('two', vendor, { baseUrl, priority: 2 })],
    routes: [
      route('image', [{ vendor, upstreamModel: model }], { modality: 'image' }),
      route('chat', [{ vendor, upstreamModel: 'm' }])
    ],
    ...timing
  })
  return { ...gateway, upstream }
}

const openaiImage = (): Response =>
  Response.json({
    created: 1_798_502_400,
    output_format: 'webp',
    data: [{ b64_json: 'QUJD', revised_prompt: 'A red fox' }],
    usage: {
      input_tokens: 10,
      output_tokens: 200,
      total_tokens: 210,
      input_tokens_details: { text_tokens: 10, image_tokens: 0 }
    }
  })

const geminiImage = (): Response =>
  Response.json({
    candidates: [
      { content: { role: 'model', parts: [{ text: 'Here' }, { inlineData: { mimeType: 'image/png', data: 'QUJD' } }] } }
    ],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 100 }
  })

const PROMPT = { model: 'image', prompt: 'A fox' }

describe('OpenAI', () => {
  test('generation', async () => {
    const { post, upstream, logs, recorded } = setup('openai', 'gpt-image-2', openaiImage)
    const response = await post('/v1/images/generations', { ...PROMPT, size: '1024x1024', quality: 'high' })
    expect(await response.json()).toEqual({
      created: 1_798_502_400,
      data: [{ b64_json: 'QUJD', revised_prompt: 'A red fox' }],
      usage: { input_tokens: 10, output_tokens: 200, total_tokens: 210 }
    })
    const [{ path, body }] = upstream.calls
    expect(path).toBe('/v1/images/generations')
    expect(body).toEqual({ model: 'gpt-image-2', prompt: 'A fox', n: 1, size: '1024x1024', quality: 'high' })
    expect(logs[0]).toMatchObject({ modality: 'image', surface: 'openai-images', outputTokens: 200, status: 200 })
    expect(recorded).toEqual([{ tokenId: 'token-1', tokens: 210 }])
  })

  test('edit, with several images and a mask', async () => {
    const { app, upstream } = setup('openai', 'gpt-image-2', openaiImage)
    const form = new FormData()
    form.set('model', 'image')
    form.set('prompt', 'Add a hat')
    form.set('n', '1')
    form.append('image[]', new File(['one'], 'one.png', { type: 'image/png' }))
    form.append('image[]', new File(['two'], 'two.png', { type: 'image/png' }))
    form.set('mask', new File(['mask'], 'mask.png', { type: 'image/png' }))
    const response = await app.request('/v1/images/edits', { method: 'POST', body: form })
    expect((await response.json()).data[0].b64_json).toBe('QUJD')
    const [{ path, form: sent }] = upstream.calls
    expect(path).toBe('/v1/images/edits')
    expect(sent?.get('model')).toBe('gpt-image-2')
    expect(sent?.getAll('image[]')).toHaveLength(2)
    expect(sent?.get('mask')).toBeInstanceOf(File)
  })

  test('a client that asked for a stream gets the finished image as an event', async () => {
    const { post } = setup('openai', 'gpt-image-2', openaiImage)
    const frames = await readSse(await post('/v1/images/generations', { ...PROMPT, stream: true }))
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ event: 'image_generation.completed', data: { b64_json: 'QUJD' } })
  })

  test('fails over without the SDK retrying on its own', async () => {
    const { post, upstream, logs } = setup('openai', 'gpt-image-2', ({ headers }) =>
      headers.get('authorization') === 'Bearer secret-of-one'
        ? Response.json({ error: { message: 'Slow down' } }, { status: 429 })
        : openaiImage()
    )
    expect((await post('/v1/images/generations', PROMPT)).status).toBe(200)
    expect(upstream.calls).toHaveLength(2)
    expect(logs[0]).toMatchObject({ accountId: 'two', failoverCount: 1 })
  })
})

describe('a stream whose image takes long', () => {
  const KEEP_ALIVE = ': keepalive\n\n'
  const setupSlow = (answer: () => Response | Promise<Response>) => {
    const state = { release: (): void => undefined }
    const released = new Promise<void>((resolve) => {
      state.release = resolve
    })
    const gateway = setup(
      'openai',
      'gpt-image-2',
      async () => {
        await released
        return answer()
      },
      { graceMs: 10, keepAliveMs: 10 }
    )
    return { ...gateway, state }
  }
  const readText = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
    const { done, value } = await reader.read()
    return done ? '' : `${new TextDecoder().decode(value)}${await readText(reader)}`
  }

  test('is kept alive until the image is there', async () => {
    const { post, state, logs } = setupSlow(openaiImage)
    const response = await post('/v1/images/generations', { ...PROMPT, stream: true })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error('the response has no body')
    const decoder = new TextDecoder()
    for (const _ of [1, 2, 3]) expect(decoder.decode((await reader.read()).value)).toBe(KEEP_ALIVE)
    expect(logs).toHaveLength(0)
    state.release()
    const frames = (await readText(reader)).split('\n\n').filter((frame) => frame.startsWith('event:'))
    expect(frames).toHaveLength(1)
    expect(frames[0]).toStartWith('event: image_generation.completed\ndata: {')
    expect(frames[0]).toContain('"b64_json":"QUJD"')
    expect(logs[0]).toMatchObject({ status: 200 })
  })

  test('a failure is an event by then, in the shape the SDK throws on', async () => {
    const { post, state } = setupSlow(() => Response.json({ error: { message: 'Bad size' } }, { status: 400 }))
    const response = await post('/v1/images/generations', { ...PROMPT, stream: true })
    state.release()
    const frames = (await readSse(response)).filter(({ event }) => event !== null)
    expect(frames).toEqual([
      {
        event: 'error',
        data: {
          type: 'error',
          error: {
            message: expect.stringContaining('Bad size'),
            type: 'invalid_request_error',
            param: null,
            code: 'invalid_request'
          }
        }
      }
    ])
  })

  test('a quick failure still has its status, and a client that does not stream waits', async () => {
    const quick = setup('openai', 'gpt-image-2', () => Response.json({ error: { message: 'No' } }, { status: 400 }))
    expect((await quick.post('/v1/images/generations', { ...PROMPT, stream: true })).status).toBe(400)

    const { post, state } = setupSlow(openaiImage)
    const pending = post('/v1/images/generations', PROMPT)
    await Bun.sleep(30)
    state.release()
    expect((await (await pending).json()).data).toHaveLength(1)
  })

  test('a client that leaves ends the request', async () => {
    const { post, state, logs, rows } = setupSlow(openaiImage)
    const response = await post('/v1/images/generations', { ...PROMPT, stream: true })
    await response.body?.cancel()
    await Bun.sleep(20)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 499 })
    expect(rows.get('one')?.cooldownUntil).toBeNull()
    state.release()
  })
})

describe('Gemini', () => {
  test('an image model answers through generateContent, once per image', async () => {
    const { post, upstream } = setup('gemini', 'gemini-3-pro-image', geminiImage)
    const response = await post('/v1/images/generations', { ...PROMPT, n: 2, size: '2048x1152' })
    expect(await response.json()).toMatchObject({
      data: [{ b64_json: 'QUJD' }, { b64_json: 'QUJD' }],
      usage: { input_tokens: 10, output_tokens: 200 }
    })
    expect(upstream.calls).toHaveLength(2)
    const [{ path, headers, body }] = upstream.calls
    expect(path).toBe('/v1beta/models/gemini-3-pro-image:generateContent')
    expect(headers.get('x-goog-api-key')).toBe('secret-of-one')
    expect(body.generationConfig).toMatchObject({
      responseModalities: ['IMAGE', 'TEXT'],
      imageConfig: { aspectRatio: '16:9', imageSize: '2K' }
    })
  })

  test('Imagen, which Google shut down for API keys, says so', async () => {
    const { post, upstream, rows } = setup('gemini', 'imagen-4.0-generate-001', geminiImage)
    const response = await post('/v1/images/generations', PROMPT)
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toContain('Imagen')
    expect(upstream.calls).toHaveLength(0)
    expect(rows.get('one')?.cooldownUntil).toBeNull()
  })

  test('a refusal in words is passed on', async () => {
    const { post } = setup('gemini', 'gemini-3-pro-image', () =>
      Response.json({ candidates: [{ content: { parts: [{ text: 'I cannot draw that.' }] } }] })
    )
    const response = await post('/v1/images/generations', PROMPT)
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toContain('I cannot draw that.')
  })

  test('the quota wait in the body becomes the cooldown', async () => {
    const { post, rows } = setup('gemini', 'gemini-3-pro-image', () =>
      Response.json(
        { error: { code: 429, message: 'Quota', status: 'RESOURCE_EXHAUSTED', details: [{ retryDelay: '3000s' }] } },
        { status: 429 }
      )
    )
    const response = await post('/v1/images/generations', PROMPT)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('3000')
    expect(rows.get('one')?.cooldownUntil?.getTime()).toBeGreaterThan(Date.now() + 2_900_000)
    expect(rows.get('one')?.cooldownReason).toBe('Quota')
  })

  test('n > 1 partial 429 preserves completed images and only retries the missing count on failover', async () => {
    const counts = { one: 0, two: 0 }
    const { post, rows, logs, recorded } = setup('gemini', 'gemini-3-pro-image', ({ headers }) => {
      if (headers.get('x-goog-api-key') === 'secret-of-one') {
        counts.one += 1
        if (counts.one === 3) {
          return Response.json(
            { error: { code: 429, message: 'Quota hit', status: 'RESOURCE_EXHAUSTED' } },
            { status: 429 }
          )
        }
        return geminiImage()
      }
      counts.two += 1
      return geminiImage()
    })
    const response = await post('/v1/images/generations', { ...PROMPT, n: 3 })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.data).toHaveLength(3)
    expect(body.usage).toEqual({ input_tokens: 15, output_tokens: 300, total_tokens: 315 })
    expect(counts).toEqual({ one: 3, two: 1 })
    expect(rows.get('one')?.cooldownUntil).not.toBeNull()
    // Each account's entry holds what was spent on it; together they are the total.
    expect(logs).toHaveLength(2)
    expect(logs[0]).toMatchObject({
      accountId: 'one',
      failoverCount: 0,
      inputTokens: 10,
      outputTokens: 200,
      status: 429,
      errorCode: 'upstream_rate_limited'
    })
    expect(logs[1]).toMatchObject({ accountId: 'two', failoverCount: 1, outputTokens: 100, status: 200 })
    expect(recorded.map(({ tokens }) => tokens)).toEqual([210, 105])
  })
})

test('images made before every account failed are still accounted for', async () => {
  const count = { calls: 0 }
  const { post, logs, recorded } = setup('gemini', 'gemini-3-pro-image', () => {
    count.calls += 1
    return count.calls === 1
      ? geminiImage()
      : Response.json({ error: { code: 429, message: 'Quota' } }, { status: 429 })
  })
  expect((await post('/v1/images/generations', { ...PROMPT, n: 2 })).status).toBe(429)
  expect(logs.map(({ accountId, status, outputTokens }) => ({ accountId, status, outputTokens }))).toEqual([
    { accountId: 'one', status: 429, outputTokens: 100 },
    { accountId: 'two', status: 429, outputTokens: undefined }
  ])
  expect(recorded).toEqual([{ tokenId: 'token-1', tokens: 105 }])
})

test('a refusal in words costs what it cost', async () => {
  const { post, logs, recorded } = setup('gemini', 'gemini-3-pro-image', () =>
    Response.json({
      candidates: [{ content: { parts: [{ text: 'I cannot draw that.' }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 8 }
    })
  )
  expect((await post('/v1/images/generations', PROMPT)).status).toBe(400)
  expect(logs).toHaveLength(1)
  expect(logs[0]).toMatchObject({ status: 400, errorCode: 'invalid_request', outputTokens: 8 })
  expect(recorded).toEqual([{ tokenId: 'token-1', tokens: 13 }])
})

test('chat and image models are not mixed up, including Gemini generateContent on OpenAI image routes', async () => {
  const { post, upstream } = setup('openai', 'gpt-image-2', openaiImage)
  const chat = { model: 'image', messages: [{ role: 'user', content: 'Hi' }] }
  expect((await post('/v1/chat/completions', chat)).status).toBe(400)
  expect((await post('/v1/images/generations', { model: 'chat', prompt: 'x' })).status).toBe(400)
  const geminiSurface = await post('/v1beta/models/image:generateContent', {
    contents: [{ role: 'user', parts: [{ text: 'Draw a fox' }] }]
  })
  expect(geminiSurface.status).toBe(400)
  expect(upstream.calls).toHaveLength(0)

  const geminiRoute = setup('gemini', 'gemini-3-pro-image', geminiImage)
  const geminiOk = await geminiRoute.post('/v1beta/models/image:generateContent', {
    contents: [{ role: 'user', parts: [{ text: 'Draw a fox' }] }]
  })
  expect(geminiOk.status).toBe(200)
})
