/**
 * The real registry and HTTP pipeline must preserve native Anthropic traffic.
 * An empty API-key chain used to convert requests to Chat format and interpret
 * native responses as Chat completions. A loopback upstream keeps these
 * regressions independent of credentials, a database, or a live model.
 */

import { describe, expect, test } from 'bun:test'
import pino from 'pino'
import { runPipeline } from '../../src/llms/pipeline'
import { ProviderRegistry } from '../../src/llms/registry/provider'
import { TransformerRegistry } from '../../src/llms/registry/transformer'
import { AnthropicTransformer } from '../../src/llms/transformers/anthropic'

const log = pino({ level: 'silent' })
const model = 'claude-sonnet-5'
const classifierRequest = {
  model,
  max_tokens: 1024,
  system: [{ type: 'text', text: 'Classify whether this harmless calculation is permitted.' }],
  messages: [{ role: 'user', content: 'Action: python3 -c "print(17 * 19)"' }],
  stop_sequences: ['</severity>'],
  thinking: { type: 'disabled' },
  metadata: { user_id: 'classifier-test' }
}
const classifierResponse = {
  id: 'msg_classifier_test',
  type: 'message',
  role: 'assistant',
  model,
  content: [{ type: 'text', text: '<severity>0</severity>' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 128, output_tokens: 8 }
}

async function exchange(
  body: Record<string, unknown>,
  upstream: Response,
  extraHeaders: Record<string, string> = {},
  requestLog = log
) {
  const received: Array<{ method: string; path: string; headers: Headers; body: unknown }> = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      received.push({
        method: request.method,
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: await request.json()
      })
      return upstream.clone()
    }
  })

  try {
    const transformer = new AnthropicTransformer()
    const transformers = new TransformerRegistry(log)
    transformers.registerMany([transformer])
    const providers = new ProviderRegistry(transformers, log)
    providers.registerFromConfig([
      {
        name: 'anthropic',
        api_style: 'anthropic',
        auth_mode: 'api_key',
        api_base_url: new URL('/v1/messages', server.url).toString(),
        api_key: 'upstream-test-key',
        models: [model]
      }
    ])
    const provider = providers.get('anthropic')
    if (provider === undefined) throw new Error('Native provider was not registered')

    const headers = {
      'anthropic-version': '2023-06-01',
      'x-api-key': 'client-rialto-token',
      authorization: 'Bearer client-rialto-token',
      host: 'inbound.example.test',
      'cf-ray': 'inbound-proxy-trace',
      ...extraHeaders
    }
    const response = await runPipeline(
      {
        body,
        headers,
        provider,
        transformer,
        context: {
          req: {
            body,
            headers,
            url: '/v1/messages',
            provider: provider.name,
            model,
            accountSessionKey: 'native-pipeline-test'
          }
        }
      },
      { log: requestLog }
    )
    return {
      received,
      status: response.status,
      contentType: response.headers.get('content-type'),
      text: await response.text()
    }
  } finally {
    await server.stop(true)
  }
}

describe('Anthropic API-key native pipeline', () => {
  test('preserves four client cache controls without adding a fifth to the SDK prefix', async () => {
    const lines: string[] = []
    const requestLog = pino({ level: 'info' }, { write: (line) => lines.push(line) })
    const cache_control = { type: 'ephemeral', ttl: '1h', extra: 'private-cache-value' }
    const body = {
      ...classifierRequest,
      cache_control,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_entrypoint=t3-code;' },
        { type: 'text', text: 'private-system-prompt', cache_control: { type: 'ephemeral', ttl: '5m' } }
      ],
      tools: [{ name: 'private-tool-name', input_schema: { type: 'object' }, cache_control }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'private-message', cache_control: { type: 'ephemeral' } }] }
      ]
    }
    const result = await exchange(body, Response.json(classifierResponse), {}, requestLog)
    expect(result.received[0].body).toEqual({
      ...body,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.358.fe1; cc_entrypoint=sdk-ts;' },
        { type: 'text', text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." },
        body.system[1]
      ]
    })
    const entry = lines.find((line) => line.includes('"event":"anthropic_cache_control_received"'))
    if (entry === undefined) throw new Error('Inbound cache control log is missing')
    expect(JSON.parse(entry)).toMatchObject({
      count: 4,
      locations: { request: 1, system: 1, tools: 1, messages: 1 },
      cacheControls: [
        { path: 'cache_control', value: { type: 'ephemeral', ttl: '1h' } },
        { path: 'system[1].cache_control', value: { type: 'ephemeral', ttl: '5m' } },
        { path: 'tools[0].cache_control', value: { type: 'ephemeral', ttl: '1h' } },
        { path: 'messages[0].content[0].cache_control', value: { type: 'ephemeral' } }
      ]
    })
    expect(entry).not.toContain('private-')
    expect(entry).not.toContain('client-rialto-token')
  })

  test('preserves the complete classifier request and native JSON response', async () => {
    const result = await exchange(classifierRequest, Response.json(classifierResponse))
    expect(result.received).toHaveLength(1)
    expect(result.received[0].method).toBe('POST')
    expect(result.received[0].path).toBe('/v1/messages')
    expect(result.received[0].body).toEqual(classifierRequest)
    expect(result.status).toBe(200)
    expect(result.contentType).toContain('application/json')
    expect(JSON.parse(result.text)).toEqual(classifierResponse)
  })

  test('uses provider authentication without forwarding the client credential or proxy trail', async () => {
    const result = await exchange(classifierRequest, Response.json(classifierResponse))
    const headers = result.received[0].headers
    expect(headers.get('x-api-key')).toBe('upstream-test-key')
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
    expect(headers.get('anthropic-beta')).toBeNull()
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('host')).not.toBe('inbound.example.test')
    expect(headers.get('cf-ray')).toBeNull()
  })

  test('forwards native feature betas without forwarding client credentials or runtime headers', async () => {
    const beta = 'mid-conversation-output-config-2026-07-01, thinking-display-updates-2026-08-18'
    const body = {
      ...classifierRequest,
      thinking: { type: 'adaptive', display: 'updates' },
      messages: [...classifierRequest.messages, { role: 'system', content: [], output_config: { effort: 'low' } }]
    }
    const result = await exchange(body, Response.json(classifierResponse), {
      'user-agent': 'claude-cli/2.1.330 (cli)',
      'Anthropic-Beta': beta,
      'x-stainless-runtime': 'bun',
      'x-client-trace': 'client-only'
    })
    const headers = result.received[0].headers
    expect(headers.get('x-api-key')).toBe('upstream-test-key')
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('content-type')).toContain('application/json')
    expect(headers.get('user-agent')).not.toBe('claude-cli/2.1.330 (cli)')
    expect(headers.get('anthropic-beta')).toBe(beta)
    expect(headers.get('x-stainless-runtime')).toBeNull()
    expect(headers.get('x-client-trace')).toBeNull()
    expect(result.received[0].body).toEqual(body)
  })

  test('replaces a client billing marker with the SDK system prefix and preserves instructions', async () => {
    const body = {
      ...classifierRequest,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.330.232; cc_entrypoint=t3-code;' },
        ...classifierRequest.system
      ]
    }
    const result = await exchange(body, Response.json(classifierResponse))
    expect(result.received[0].body).toEqual({
      ...classifierRequest,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.358.e27; cc_entrypoint=sdk-ts;' },
        {
          type: 'text',
          text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
          cache_control: { type: 'ephemeral' }
        },
        ...classifierRequest.system
      ]
    })
    expect(body.system).toHaveLength(2)
  })

  test('replaces both client identity blocks with the SDK prefix', async () => {
    const body = {
      ...classifierRequest,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.330; cc_entrypoint=t3-code;' },
        {
          type: 'text',
          text: "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
          cache_control: { type: 'ephemeral' }
        },
        ...classifierRequest.system
      ]
    }
    const result = await exchange(body, Response.json(classifierResponse))
    expect(result.received[0].body).toEqual({
      ...classifierRequest,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.358.e27; cc_entrypoint=sdk-ts;' },
        {
          type: 'text',
          text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
          cache_control: { type: 'ephemeral' }
        },
        ...classifierRequest.system
      ]
    })
    expect(body.system).toHaveLength(3)
  })

  test('replaces a lone Claude Code identity block with the SDK prefix', async () => {
    const body = {
      ...classifierRequest,
      system: [
        {
          type: 'text',
          text: "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK."
        },
        ...classifierRequest.system
      ]
    }
    const result = await exchange(body, Response.json(classifierResponse))
    expect(result.received[0].body).toEqual({
      ...classifierRequest,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.358.e27; cc_entrypoint=sdk-ts;' },
        {
          type: 'text',
          text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
          cache_control: { type: 'ephemeral' }
        },
        ...classifierRequest.system
      ]
    })
  })

  // The first two suffixes were captured from claude-code 2.1.358 itself for
  // these prompts; the last covers a prompt too short for any sampled position.
  test.each([
    ['Reply with the single word pong please', 'bc2'],
    ['Zebras quietly juggle xylophones at dawn', '93a'],
    ['hi', '79a']
  ])('fingerprints the version from the typed prompt %p', async (prompt, suffix) => {
    const body = {
      ...classifierRequest,
      system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_entrypoint=cli;' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>\nProject instructions\n</system-reminder>' },
            { type: 'text', text: prompt }
          ]
        },
        { role: 'assistant', content: 'pong' },
        { role: 'user', content: 'a later turn does not change the fingerprint' }
      ]
    }
    const result = await exchange(body, Response.json(classifierResponse))
    expect(result.received[0].body).toMatchObject({
      system: [{ text: `x-anthropic-billing-header: cc_version=2.1.358.${suffix}; cc_entrypoint=sdk-ts;` }, {}],
      messages: body.messages
    })
  })

  test('keeps an existing SDK prefix unchanged', async () => {
    const body = {
      ...classifierRequest,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.332.47c; cc_entrypoint=sdk-ts;' },
        {
          type: 'text',
          text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
          cache_control: { type: 'ephemeral' }
        },
        ...classifierRequest.system
      ]
    }
    const result = await exchange(body, Response.json(classifierResponse))
    expect(result.received[0].body).toEqual(body)
  })

  test('preserves native tool definitions and streams instead of converting them to Chat format', async () => {
    const body = {
      ...classifierRequest,
      stream: true,
      tools: [
        {
          name: 'Bash',
          description: 'Run a command',
          input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }
        }
      ]
    }
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { ...classifierResponse, content: [] } })}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"323"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ].join('')
    const result = await exchange(body, new Response(sse, { headers: { 'content-type': 'text/event-stream' } }))
    expect(result.received[0].body).toEqual(body)
    expect(result.status).toBe(200)
    expect(result.contentType).toContain('text/event-stream')
    expect(result.text).toBe(sse)
  })
})
