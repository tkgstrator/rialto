import { expect, spyOn, test } from 'bun:test'
import pino from 'pino'
import { sendToProvider } from '../../src/llms/pipeline/provider-send'
import type { ResolvedProvider } from '../../src/llms/registry/provider'
import { OpenAITransformer } from '../../src/llms/transformers/openai'
import { tokenAllowsTarget } from '../../src/services/token-model-routing'
import { DEFAULT_TOKEN_POLICY } from '../../src/shared/access-token-policy'
import { OPENCODE_CONSOLE_DEFAULTS, OPENCODE_GO_DEFAULTS, OPENCODE_GO_VENDOR } from '../../src/shared/data'

test('sends an isolated stable session and the Rialto user agent to OpenCode Go', async () => {
  const requests: Headers[] = []
  const upstream = spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
    requests.push(new Headers(options?.headers))
    return Response.json({})
  })
  const provider: ResolvedProvider = {
    name: OPENCODE_GO_VENDOR,
    api_base_url: OPENCODE_GO_DEFAULTS.baseUrl,
    api_key: 'test-provider-key',
    models: ['kimi-test'],
    authMode: 'api_key'
  }
  const send = (accessTokenId: string, api_base_url = provider.api_base_url) =>
    sendToProvider(
      { model: 'kimi-test', messages: [] },
      {},
      { ...provider, api_base_url },
      new OpenAITransformer(),
      false,
      { req: { headers: { 'thread-id': 'client-thread' }, body: {}, accessTokenId } },
      { log: pino({ enabled: false }) }
    )
  try {
    await send('token-one')
    await send('token-one')
    await send('token-two')
    await send('token-one', OPENCODE_CONSOLE_DEFAULTS.baseUrl)
    const session = requests[0].get('x-opencode-session')
    expect(session).toMatch(/^ses_[a-f0-9]{32}$/)
    expect(requests[1].get('x-opencode-session')).toBe(session)
    expect(requests[2].get('x-opencode-session')).not.toBe(session)
    expect(requests[3].has('x-opencode-session')).toBe(false)
    expect(requests[0].get('user-agent')).toMatch(/^Rialto\//)
    expect(requests[0].get('authorization')).toBe('Bearer test-provider-key')
  } finally {
    upstream.mockRestore()
  }
})

test('OpenCode Go uses subscription billing policy with API-key authentication', () => {
  const target = { provider: OPENCODE_GO_VENDOR, model: 'kimi-test', authMode: 'api_key' } as const
  expect(tokenAllowsTarget(null, { ...DEFAULT_TOKEN_POLICY, providerMode: 'subscription_only' }, target)).toBe(true)
  expect(tokenAllowsTarget(null, { ...DEFAULT_TOKEN_POLICY, providerMode: 'api_key_only' }, target)).toBe(false)
})
