/** Terms of an answer that the CLIs cannot keep: JSON, and where to stop. */
import { describe, expect, test } from 'bun:test'
import type { CanonicalStreamEvent } from '@/core/ir'
import { executeCliHarness } from '@/gateway/harnesses'
import type { ChatExecutor } from '@/gateway/sdk'
import type { Vendor } from '@/generated/prisma/client'
import { chatRequest, harnessAccount, rejection } from '../harnesses/helpers'
import { account, createGateway, route } from './helpers'
import { CHAT, FINISH, text, USAGE } from './scripted'

const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } } }

const setup = (vendors: Vendor[]) => {
  const seen: string[] = []
  const executor: ChatExecutor = async ({ account: { id }, request }) => {
    seen.push(id)
    if (request.stream) {
      return (async function* (): AsyncGenerator<CanonicalStreamEvent> {
        yield text('{}')
        yield FINISH
      })()
    }
    return {
      id: 'x',
      model: 'm',
      createdAtMs: 0,
      content: [{ type: 'text', text: '{}' }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: USAGE,
      warnings: []
    }
  }
  const gateway = createGateway({
    accounts: vendors.map((vendor) => account(vendor, vendor)),
    routes: [
      route(
        'gpt',
        vendors.map((vendor) => ({ vendor, upstreamModel: 'm' }))
      )
    ],
    deps: { chatExecutor: executor, cliExecutor: executor }
  })
  return { ...gateway, seen }
}

const TERMS: [string, string, object][] = [
  [
    'json_schema',
    '/v1/chat/completions',
    { response_format: { type: 'json_schema', json_schema: { name: 'a', schema: SCHEMA } } }
  ],
  ['json_object', '/v1/chat/completions', { response_format: { type: 'json_object' } }],
  ['stop', '/v1/chat/completions', { stop: ['END'] }],
  [
    'output_config',
    '/v1/messages',
    { max_tokens: 9, output_config: { format: { type: 'json_schema', schema: SCHEMA } } }
  ],
  ['stop_sequences', '/v1/messages', { max_tokens: 9, stop_sequences: ['END'] }]
]

describe.each([true, false])('with stream: %p', (stream) => {
  test.each(TERMS)('%s goes past the CLI to an API key target', async (_name, path, terms) => {
    const { post, seen, logs } = setup(['claude_cli', 'openai'])
    const response = await post(path, { ...CHAT, ...terms, stream })
    expect(response.status).toBe(200)
    await response.text()
    expect(seen).toEqual(['openai'])
    // The CLI was never a candidate, so nothing failed over.
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ vendor: 'openai', failoverCount: 0, isTerminal: true })
  })

  test.each(TERMS)('%s on a route with nothing but CLIs is a 400', async (_name, path, terms) => {
    const { post, seen } = setup(['claude_cli', 'codex_cli'])
    const response = await post(path, { ...CHAT, ...terms, stream })
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toContain('not supported on CLI harness targets')
    expect(seen).toEqual([])
  })

  test.each([{ response_format: { type: 'text' } }, { stop: [] }, { temperature: 0.5 }])(
    'the CLI still answers %j',
    async (settings) => {
      const { post, seen } = setup(['claude_cli', 'openai'])
      const response = await post('/v1/chat/completions', { ...CHAT, ...settings, stream })
      expect(response.status).toBe(200)
      await response.text()
      expect(seen).toEqual(['claude_cli'])
    }
  )

  test('the harness itself refuses, before it starts a CLI', async () => {
    for (const terms of [{ responseFormat: { type: 'json' as const } }, { stopSequences: ['END'] }]) {
      const request = chatRequest({ ...terms, stream })
      const input = { account: harnessAccount('claude_cli'), upstreamModel: 'm', request }
      expect(await rejection(executeCliHarness(input))).toMatchObject({ code: 'invalid_request' })
    }
  })
})
