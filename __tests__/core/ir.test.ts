import { describe, expect, test } from 'bun:test'
import { fromSdkUsage, toCallOptions, totalTokens } from '@/core/ir'

const NONE = { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }

describe('fromSdkUsage', () => {
  test('keeps cached input apart from uncached', () => {
    const usage = fromSdkUsage({
      inputTokens: { total: 100, noCache: 20, cacheRead: 70, cacheWrite: 10 },
      outputTokens: { total: 50, text: 30, reasoning: 20 }
    })
    expect(usage).toEqual({
      inputTokens: 20,
      cacheReadTokens: 70,
      cacheWriteTokens: 10,
      outputTokens: 50,
      reasoningTokens: 20
    })
    expect(totalTokens(usage)).toBe(150)
  })

  test('derives what a vendor left out, and never goes negative', () => {
    const output = { total: undefined, text: 5, reasoning: 7 }
    expect(fromSdkUsage({ inputTokens: { ...NONE, total: 100, cacheRead: 40 }, outputTokens: output })).toMatchObject({
      inputTokens: 60,
      outputTokens: 12
    })
    expect(fromSdkUsage({ inputTokens: { ...NONE, cacheRead: 40 }, outputTokens: output }).inputTokens).toBe(0)
  })
})

test('toCallOptions passes the settings on and drops what is only the gateway’s', () => {
  const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }]
  const options = toCallOptions(
    { surface: 'openai-chat', model: 'alias', stream: true, messages, temperature: 0.5 },
    { headers: { 'x-test': '1' } }
  )
  expect(options).toEqual({ prompt: messages, temperature: 0.5, headers: { 'x-test': '1' } })
})
