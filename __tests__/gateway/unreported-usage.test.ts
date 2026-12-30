/** An upstream that does not say what an answer cost has not given it away. */
import { afterEach, describe, expect, test } from 'bun:test'
import type { CanonicalStreamEvent, CanonicalUsage } from '@/core/ir'
import { createRateLimiter } from '@/core/rate-limit'
import type { Vendor } from '@/generated/prisma/client'
import { account, createGateway, readSse, route, sseResponse, startUpstream, type Wire } from './helpers'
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

const completionStream = (usage?: object): Response => {
  const chunk = (delta: object, finish_reason: string | null) => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta, finish_reason }]
  })
  const last = usage === undefined ? [] : [{ ...chunk({}, null), choices: [], usage }]
  return sseResponse([chunk({ role: 'assistant', content: LONG }, null), chunk({}, 'stop'), ...last])
}

const ROUGHLY = LONG.length / 5

describe('text without usage', () => {
  test.each([
    ['blocking', false, () => completion()],
    ['blocking, with null counts', false, () => completion({ prompt_tokens: null, completion_tokens: null })],
    ['streaming', true, () => completionStream()]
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

describe('the client is told what it is charged for', () => {
  const REPORTED = { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 }
  const answer = (stream: boolean, usage?: object) => () => (stream ? completionStream(usage) : completion(usage))
  const openaiCounts = (usage: Wire) => [usage.prompt_tokens, usage.completion_tokens]
  const anthropicCounts = (usage: Wire) => [usage.input_tokens, usage.output_tokens]
  const geminiCounts = (usage: Wire) => [usage.promptTokenCount, usage.candidatesTokenCount]
  const MESSAGES = { ...CHAT, max_tokens: 1_000 }
  const RESPONSES = { model: 'gpt', input: LONG }
  const CONTENTS = { contents: [{ role: 'user', parts: [{ text: LONG }] }] }
  const surfaces: [string, boolean, string, object, (data: Wire) => Wire, (usage: Wire) => number[]][] = [
    ['Chat', false, '/v1/chat/completions', CHAT, (data) => data.usage, openaiCounts],
    [
      'Chat',
      true,
      '/v1/chat/completions',
      { ...CHAT, stream: true, stream_options: { include_usage: true } },
      (data) => data.usage,
      openaiCounts
    ],
    ['Messages', false, '/v1/messages', MESSAGES, (data) => data.usage, anthropicCounts],
    ['Messages', true, '/v1/messages', { ...MESSAGES, stream: true }, (data) => data.usage, anthropicCounts],
    ['Responses', false, '/v1/responses', RESPONSES, (data) => data.usage, anthropicCounts],
    [
      'Responses',
      true,
      '/v1/responses',
      { ...RESPONSES, stream: true },
      (data) => data.response?.usage,
      anthropicCounts
    ],
    ['Gemini', false, '/v1beta/models/gpt:generateContent', CONTENTS, (data) => data.usageMetadata, geminiCounts],
    ['Gemini', true, '/v1beta/models/gpt:streamGenerateContent', CONTENTS, (data) => data.usageMetadata, geminiCounts]
  ]

  describe.each(surfaces)('%s, streaming: %p', (_name, stream, path, body, usageOf, countsOf) => {
    const ask = async (usage?: object) => {
      const { post, logs, recorded } = setup('openai_compat', answer(stream, usage))
      const response = await post(stream && path.startsWith('/v1beta') ? `${path}?alt=sse` : path, body)
      expect(response.status).toBe(200)
      const answers: Wire[] = stream ? (await readSse(response)).map(({ data }) => data) : [await response.json()]
      const seen = answers.map(usageOf).filter((found) => found !== undefined && found !== null)
      expect(seen.length).toBeGreaterThan(0)
      expect(logs).toHaveLength(1)
      return { counts: countsOf(seen[seen.length - 1]), log: logs[0], recorded }
    }

    test('missing counts are estimated, the same for client, log and token limit', async () => {
      const { counts, log, recorded } = await ask()
      const [input, output] = counts
      expect(input).toBeGreaterThan(ROUGHLY)
      expect(output).toBeGreaterThan(ROUGHLY)
      expect(counts).toEqual([Number(log.inputTokens), Number(log.outputTokens)])
      expect(recorded).toEqual([input + output])
    })

    test('reported counts are passed on untouched', async () => {
      const { counts, log, recorded } = await ask(REPORTED)
      expect(counts).toEqual([7, 9])
      expect(log).toMatchObject({ inputTokens: 7, outputTokens: 9 })
      expect(recorded).toEqual([16])
    })
  })

  test('a count that was reported stays beside one that is estimated', async () => {
    const { post, logs } = setup('openai_compat', () => completion({ prompt_tokens: 7 }))
    const { usage } = await (await post('/v1/chat/completions', CHAT)).json()
    expect(usage).toMatchObject({ prompt_tokens: 7, completion_tokens: Number(logs[0].outputTokens) })
    expect(usage.completion_tokens).toBeGreaterThan(ROUGHLY)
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

  test.each([
    ['none', undefined, undefined],
    ['null', null, undefined],
    ['no output count', { input_tokens: 10 }, undefined],
    ['all of it', { input_tokens: 10, output_tokens: 200 }, { input_tokens: 10, output_tokens: 200, total_tokens: 210 }]
  ])('the client is given usage only when it is whole: %s', async (_name, usage, expected) => {
    const { post } = setup('openai', openaiImage(usage), 'image')
    const body = await (await post('/v1/images/generations', PROMPT)).json()
    const frames = await readSse(await post('/v1/images/generations', { ...PROMPT, stream: true }))
    expect(frames).toHaveLength(1)
    for (const answer of [body, frames[0].data]) {
      expect('usage' in answer).toBe(expected !== undefined)
      expect(answer.usage).toEqual(expected)
    }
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

  test.each([
    ['the account that failed', [undefined, REPORTED]],
    ['the account that took over', [REPORTED, undefined]]
  ])('a batch finished elsewhere has no usage when %s did not report any', async (_name, [first, second]) => {
    const { post } = setup(
      'gemini',
      (_call, index) => {
        if (index === 1) return Response.json({ error: { code: 429, message: 'Quota' } }, { status: 429 })
        return geminiImage(index === 0 ? first : second)
      },
      'image',
      ['one', 'two']
    )
    const body = await (await post('/v1/images/generations', { ...PROMPT, n: 2 })).json()
    expect(body.data).toHaveLength(2)
    expect('usage' in body).toBe(false)
  })

  test("an image made through Gemini's chat endpoint likewise", async () => {
    const { post, logs } = setup('gemini', () => geminiImage(), 'image')
    const body = { contents: [{ role: 'user', parts: [{ text: 'Draw a fox' }] }] }
    expect((await post('/v1beta/models/gpt:generateContent', body)).status).toBe(200)
    expect(logs[0]).toMatchObject({ status: 200, costUsd: null })
  })
})
