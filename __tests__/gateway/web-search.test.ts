/** A search the client limited is never answered with an unlimited one. */
import { afterEach, describe, expect, test } from 'bun:test'
import type { CanonicalTool } from '@/core/ir'
import { prepareRequest } from '@/gateway/sdk/prepare'
import { decodeGeminiRequest } from '@/gateway/transformers'
import type { Vendor } from '@/generated/prisma/client'
import { chatRequest } from '../harnesses/helpers'
import { account, createGateway, openaiTextJson, route, startUpstream } from './helpers'
import { FINISH, scripted, text } from './scripted'

type SearchId = 'anthropic.web_search_20250305' | 'openai.web_search' | 'google.google_search'

const search = (id: SearchId, args: Record<string, unknown> = {}): CanonicalTool => ({
  type: 'provider',
  id,
  name: 'web_search',
  args
})

const prepared = (tool: CanonicalTool, vendor: Vendor) => prepareRequest(chatRequest({ tools: [tool] }), vendor)

const TOKYO = { type: 'approximate', city: 'Tokyo' }

describe('settings of a web search', () => {
  test('reach their own vendor untouched', () => {
    const args = { allowedDomains: ['a.com/docs'], maxUses: 3, somethingNew: true }
    const native = search('anthropic.web_search_20250305', args)
    expect(prepared(native, 'anthropic').tools).toEqual([native])
    const openai = search('openai.web_search', { searchContextSize: 'low', filters: { allowedDomains: ['a.com'] } })
    expect(prepared(openai, 'openai').tools).toEqual([openai])
  })

  test('are translated where the other vendor has the same ones', () => {
    const toOpenai = prepared(
      search('anthropic.web_search_20250305', { allowedDomains: ['a.com'], userLocation: TOKYO, maxUses: 3 }),
      'openai'
    )
    expect(toOpenai.tools).toMatchObject([
      { id: 'openai.web_search', args: { filters: { allowedDomains: ['a.com'] }, userLocation: TOKYO } }
    ])
    expect(toOpenai.providerOptions?.openai).toEqual({ store: false, maxToolCalls: 3 })
    const toAnthropic = prepared(
      search('openai.web_search', { filters: { blockedDomains: ['b.com'] }, userLocation: { ...TOKYO, region: null } }),
      'anthropic'
    )
    expect(toAnthropic.tools).toEqual([
      search('anthropic.web_search_20250305', { blockedDomains: ['b.com'], userLocation: TOKYO })
    ])
  })

  test.each<[SearchId, Record<string, unknown>, Vendor, string]>([
    ['anthropic.web_search_20250305', { allowedDomains: ['a.com'] }, 'gemini', 'allowedDomains'],
    ['anthropic.web_search_20250305', { blockedDomains: ['a.com'] }, 'gemini', 'blockedDomains'],
    ['anthropic.web_search_20250305', { userLocation: TOKYO }, 'gemini', 'userLocation'],
    ['anthropic.web_search_20250305', { maxUses: 1 }, 'gemini', 'maxUses'],
    ['anthropic.web_search_20250305', { allowedDomains: ['a.com/docs'] }, 'openai', 'allowedDomains'],
    ['openai.web_search', { searchContextSize: 'low' }, 'anthropic', 'searchContextSize'],
    ['openai.web_search', { externalWebAccess: false }, 'anthropic', 'externalWebAccess'],
    [
      'openai.web_search',
      { filters: { allowedDomains: ['a.com'], blockedDomains: ['b.com'] } },
      'anthropic',
      'blockedDomains'
    ],
    ['google.google_search', { timeRangeFilter: { startTime: 'a', endTime: 'b' } }, 'openai', 'timeRangeFilter'],
    ['openai.web_search', { aSettingOfTomorrow: 1 }, 'gemini', 'aSettingOfTomorrow']
  ])('%s with %j is refused for %s', (id, args, vendor, named) => {
    expect(() => prepared(search(id, args), vendor)).toThrow(named)
  })

  test.each<[SearchId, Record<string, unknown>]>([
    ['openai.web_search', { externalWebAccess: true, filters: null, userLocation: null }],
    ['anthropic.web_search_20250305', { allowedDomains: [], allowedCallers: ['direct'] }]
  ])('%s with %j asks for nothing special', (id, args) => {
    expect(prepared(search(id, args), 'gemini').tools).toMatchObject([{ id: 'google.google_search', args: {} }])
  })

  test("Google's own are no longer lost on the way in", () => {
    const body = {
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      tools: [{ google_search: { time_range_filter: { start_time: 'a', end_time: 'b' } } }]
    }
    const { tools } = decodeGeminiRequest(body, { model: 'm', stream: false })
    expect(tools).toMatchObject([{ args: { timeRangeFilter: { startTime: 'a', endTime: 'b' } } }])
  })
})

describe('a route with several vendors', () => {
  const running: { stop: () => void }[] = []
  afterEach(() => {
    for (const upstream of running.splice(0)) upstream.stop()
  })

  const ask = (tool: object, stream: boolean) => ({
    model: 'gpt',
    max_tokens: 9,
    stream,
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', ...tool }]
  })

  test.each([true, false])('skips the vendor that cannot limit the search, with stream: %p', async (stream) => {
    const seen: string[] = []
    const { post, logs } = createGateway({
      accounts: [account('g', 'gemini'), account('a', 'anthropic')],
      routes: [
        route('gpt', [
          { vendor: 'gemini', upstreamModel: 'm' },
          { vendor: 'anthropic', upstreamModel: 'm' }
        ])
      ],
      deps: {
        chatExecutor: async (args) => {
          if (args.request.stream) return scripted({ g: [text('g'), FINISH], a: [text('a'), FINISH] }, seen)(args)
          seen.push(args.account.id)
          return {
            id: 'x',
            model: 'm',
            createdAtMs: 0,
            content: [],
            finishReason: { unified: 'stop', raw: undefined },
            usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
            warnings: []
          }
        }
      }
    })
    await (await post('/v1/messages', ask({ allowed_domains: ['a.com'] }, stream))).text()
    await (await post('/v1/messages', ask({}, stream))).text()
    expect(seen).toEqual(['a', 'g'])
    expect(logs[0]).toMatchObject({ vendor: 'anthropic', failoverCount: 0 })
  })

  test('is a 400 naming the setting when none of them can', async () => {
    const { post, seen } = (() => {
      const asked: string[] = []
      const executor = scripted({}, asked)
      const gateway = createGateway({
        accounts: [account('c', 'claude_cli'), account('g', 'gemini')],
        routes: [
          route('gpt', [
            { vendor: 'claude_cli', upstreamModel: 'm' },
            { vendor: 'gemini', upstreamModel: 'm' }
          ])
        ],
        deps: { chatExecutor: executor, cliExecutor: executor }
      })
      return { ...gateway, seen: asked }
    })()
    const response = await post('/v1/messages', ask({ blocked_domains: ['a.com'] }, false))
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toContain('not supported by gemini: blockedDomains')
    expect(seen).toEqual([])
  })

  test('the limits are in what OpenAI is sent', async () => {
    const upstream = startUpstream(() => openaiTextJson('Hi'))
    running.push(upstream)
    const { post } = createGateway({
      accounts: [account('o', 'openai', { baseUrl: `${upstream.url}/v1` })],
      routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'gpt-6.3-astra' }])]
    })
    const response = await post('/v1/messages', ask({ allowed_domains: ['a.com'], max_uses: 2 }, false))
    expect(response.status).toBe(200)
    expect(upstream.calls[0].body).toMatchObject({
      max_tool_calls: 2,
      tools: [{ type: 'web_search', filters: { allowed_domains: ['a.com'] } }]
    })
  })
})
