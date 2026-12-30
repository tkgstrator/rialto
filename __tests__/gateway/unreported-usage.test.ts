/** An upstream that does not say what an answer cost has not given it away. */
import { afterEach, describe, expect, test } from 'bun:test'
import type { CanonicalStreamEvent, CanonicalUsage } from '@/core/ir'
import { createRateLimiter } from '@/core/rate-limit'
import type { Vendor } from '@/generated/prisma/client'
import { account, createGateway, route, sseResponse, startUpstream } from './helpers'
import { setupScripted, text, USAGE } from './scripted'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

const LONG = 'All work and no play makes a long answer. '.repeat(20)
const CHAT = { model: 'gpt', messages: [{ role: 'user', content: LONG }] }
const PRICES = { inputPer1M: 1, outputPer1M: 10 }
const finishWith = (usage: Partial<CanonicalUsage>): CanonicalStreamEvent => ({
  type: 'finish',
  finishReason: { unified: 'stop', raw: undefined },
  usage: { ...USAGE, ...usage }
})

const setup = (
  vendor: Vendor,
  handler: Parameters<typeof startUpstream>[0],
  modality: 'chat' | 'image' = 'chat',
  accounts = ['one']
) => {
  const upstream = startUpstream(handler)
  running.push(upstream)
  const baseUrl = `${upstream.url}/${vendor === 'gemini' ? 'v1beta' : 'v1'}`
  const limiter = createRateLimiter()
  const recorded: number[] = []
  const gateway = createGateway({
    accounts: accounts.map((id, priority) => account(id, vendor, { baseUrl, priority })),
    routes: [route('gpt', [{ vendor, upstreamModel: 'm' }], { modality, ...PRICES })],
    deps: {
      limiter: {
        recordTokens: (tokenId, tokens) => {
          recorded.push(tokens)
          limiter.recordTokens(tokenId, tokens)
        }
      }
    }
  })
  return { ...gateway, limiter, recorded }
}

const completion = (usage?: object): Response =>
  Response.json({
    id: 'c',
    object: 'chat.completion',
    created: 1,
    model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: LONG }, finish_reason: 'stop' }],
    ...(usage === undefined ? {} : { usage })
  })

const completionStream = (): Response => {
  const chunk = (delta: object, finish_reason: string | null) => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta, finish_reason }]
  })
  return sseResponse([chunk({ role: 'assistant', content: LONG }, null), chunk({}, 'stop')])
}

const ROUGHLY = LONG.length / 5

describe('text without usage', () => {
  test.each([
    ['blocking', false, () => completion()],
    ['blocking, with null counts', false, () => completion({ prompt_tokens: null, completion_tokens: null })],
    ['streaming', true, completionStream]
  ])('%s: estimated, priced, and held against the token limit', async (_name, stream, answer) => {
    const { post, logs, recorded, limiter } = setup('openai_compat', answer)
    const response = await post('/v1/chat/completions', { ...CHAT, stream })
    expect(response.status).toBe(200)
    await response.text()
    expect(logs).toHaveLength(1)
    const [{ inputTokens, outputTokens, costUsd }] = logs
    expect(logs[0]).toMatchObject({ status: 200, errorCode: null })
    expect(inputTokens).toBeGreaterThan(ROUGHLY)
    expect(outputTokens).toBeGreaterThan(ROUGHLY)
    expect(costUsd).toBeCloseTo((Number(inputTokens) + Number(outputTokens) * 10) / 1_000_000, 10)
    expect(recorded).toEqual([Number(inputTokens) + Number(outputTokens)])
    expect(limiter.checkTpm('token-1', 100).allowed).toBe(false)
  })

  test('only the side that is missing is estimated', async () => {
    const { post, logs } = setup('openai_compat', () => completion({ prompt_tokens: 7 }))
    await post('/v1/chat/completions', CHAT)
    expect(logs[0].inputTokens).toBe(7)
    expect(logs[0].outputTokens).toBeGreaterThan(ROUGHLY)
  })

  test('a CLI that reports nothing is no different', async () => {
    const { post, logs } = setupScripted(
      { a: [text(LONG), finishWith({ inputTokens: 0, outputTokens: 0 })] },
      'claude_cli'
    )
    await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    expect(logs[0].inputTokens).toBeGreaterThan(ROUGHLY)
    expect(logs[0].outputTokens).toBeGreaterThan(ROUGHLY)
  })

  test('an answer that is truly empty is charged its prompt alone', async () => {
    const { post, logs } = setupScripted({ a: [finishWith({ outputTokens: 0 })] })
    await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    expect(logs[0]).toMatchObject({ inputTokens: 3, outputTokens: 0 })
  })
})

describe('images without usage', () => {
  const PROMPT = { model: 'gpt', prompt: 'A fox' }
  const openaiImage = (usage?: object | null) => (): Response =>
    Response.json({ created: 1, data: [{ b64_json: 'QUJD' }], ...(usage === undefined ? {} : { usage }) })
  const geminiImage = (usageMetadata?: object): Response =>
    Response.json({
      candidates: [{ content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: 'QUJD' } }] } }],
      ...(usageMetadata === undefined ? {} : { usageMetadata })
    })
  const REPORTED = { promptTokenCount: 5, candidatesTokenCount: 100 }

  test.each([
    ['none', undefined],
    ['null', null],
    ['no output count', { input_tokens: 10 }]
  ])('OpenAI generation with %s: the price is unknown, not zero', async (_name, usage) => {
    const { post, logs, recorded } = setup('openai', openaiImage(usage), 'image')
    expect((await post('/v1/images/generations', PROMPT)).status).toBe(200)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 200, modality: 'image', costUsd: null })
    expect(recorded[0]).toBeGreaterThan(0)
  })

  test('OpenAI edit', async () => {
    const { app, logs } = setup('openai', openaiImage(), 'image')
    const form = new FormData()
    form.set('model', 'gpt')
    form.set('prompt', 'Add a hat')
    form.set('image', new File(['one'], 'one.png', { type: 'image/png' }))
    expect((await app.request('/v1/images/edits', { method: 'POST', body: form })).status).toBe(200)
    expect(logs[0]).toMatchObject({ status: 200, costUsd: null })
  })

  test('reported usage is still priced', async () => {
    const { post, logs } = setup('openai', openaiImage({ input_tokens: 10, output_tokens: 200 }), 'image')
    await post('/v1/images/generations', PROMPT)
    expect(logs[0].costUsd).toBeCloseTo(0.00201, 10)
  })

  test('a Gemini batch is priced only when every image in it was', async () => {
    const whole = setup('gemini', () => geminiImage(REPORTED), 'image')
    await whole.post('/v1/images/generations', { ...PROMPT, n: 2 })
    expect(whole.logs[0].costUsd).toBeCloseTo(0.00201, 10)
    const partly = setup('gemini', (_call, index) => geminiImage(index === 0 ? REPORTED : undefined), 'image')
    expect((await partly.post('/v1/images/generations', { ...PROMPT, n: 2 })).status).toBe(200)
    expect(partly.logs[0]).toMatchObject({ outputTokens: 100, costUsd: null })
  })

  test('images kept from an account that then failed are logged at an unknown price', async () => {
    const { post, logs, recorded } = setup(
      'gemini',
      (_call, index) =>
        index === 1 ? Response.json({ error: { code: 429, message: 'Quota' } }, { status: 429 }) : geminiImage(),
      'image',
      ['one', 'two']
    )
    expect((await post('/v1/images/generations', { ...PROMPT, n: 2 })).status).toBe(200)
    expect(logs.map(({ accountId, isTerminal, costUsd }) => [accountId, isTerminal, costUsd])).toEqual([
      ['one', false, null],
      ['two', true, null]
    ])
    expect(recorded).toHaveLength(2)
  })

  test("an image made through Gemini's chat endpoint likewise", async () => {
    const { post, logs } = setup('gemini', () => geminiImage(), 'image')
    const body = { contents: [{ role: 'user', parts: [{ text: 'Draw a fox' }] }] }
    expect((await post('/v1beta/models/gpt:generateContent', body)).status).toBe(200)
    expect(logs[0]).toMatchObject({ status: 200, costUsd: null })
  })
})
