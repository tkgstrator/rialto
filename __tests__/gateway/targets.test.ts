import { afterEach, describe, expect, test } from 'bun:test'
import { ModelResultSchema } from '@/app/api-client'
import { GatewayError } from '@/core/ir'
import { read, setup } from '../api/admin-helpers'
import { withEnv } from '../core/env-vars'
import { account, createGateway, route, startUpstream } from './helpers'
import { CHAT, FINISH, failed, scripted, setupScripted, TOOLS, text } from './scripted'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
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

  test('targets of equal priority are tried in the order the admin API lists them', async () => {
    const targets = [
      { vendor: 'openai_compat' as const, upstreamModel: 'a' },
      { vendor: 'openai' as const, upstreamModel: 'b' },
      { vendor: 'openai' as const, upstreamModel: 'a' },
      { vendor: 'openai' as const, upstreamModel: 'B' },
      { vendor: 'gemini' as const, upstreamModel: 'a' },
      { vendor: 'anthropic' as const, upstreamModel: 'z' }
    ].map((target) => ({ ...target, priority: 100 }))
    const expected = ['anthropic/z', 'openai/B', 'openai/a', 'openai/b', 'gemini/a', 'openai_compat/a']

    for (const inserted of [targets, [...targets].reverse()]) {
      const created = await setup().call('POST', '/models', { modelName: 'gpt', targets: inserted })
      const listed = (await read(ModelResultSchema, created)).model.targets
      expect(listed.map(({ vendor, upstreamModel }) => `${vendor}/${upstreamModel}`)).toEqual(expected)

      const tried: string[] = []
      const { post } = createGateway({
        // An account per target: one that failed is not asked again.
        accounts: inserted.map(({ vendor, upstreamModel }) => account(`${vendor}/${upstreamModel}`, vendor)),
        routes: [
          route(
            'gpt',
            inserted.map((target) => ({ ...target, accountId: `${target.vendor}/${target.upstreamModel}` }))
          )
        ],
        deps: {
          chatExecutor: async ({ account: { vendor }, upstreamModel }) => {
            tried.push(`${vendor}/${upstreamModel}`)
            throw new GatewayError('upstream_error', 'Failed')
          }
        }
      })
      expect((await post('/v1/chat/completions', CHAT)).status).toBe(502)
      expect(tried).toEqual(expected)
    }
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
    await withEnv({ RIALTO_ALLOW_PASSTHROUGH: 'true' }, async () => {
      await (await ask('openai/unlisted')).text()
    })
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

describe('models no route covers', () => {
  const setup = () => {
    const seen: string[] = []
    const gateway = createGateway({
      accounts: [account('a', 'openai'), account('g', 'gemini'), account('c', 'claude_cli')],
      routes: [route('team models/fast one', [{ vendor: 'openai', upstreamModel: 'x' }])],
      deps: {
        chatExecutor: scripted({ a: [text('a'), FINISH], g: [text('g'), FINISH] }, seen),
        cliExecutor: scripted({ c: [text('c'), FINISH] }, seen)
      }
    })
    const ask = (model: string) => gateway.post('/v1/chat/completions', { ...CHAT, model, stream: true })
    return { ...gateway, ask, seen }
  }

  test.each([undefined, 'false', '1', 'TRUE'])(
    'naming a vendor does not open its whole catalogue with RIALTO_ALLOW_PASSTHROUGH=%p',
    async (setting) => {
      const { ask, seen, logs } = setup()
      await withEnv({ RIALTO_ALLOW_PASSTHROUGH: setting }, async () => {
        const response = await ask('openai/gpt-6.3-astra-pro')
        expect(response.status).toBe(404)
        expect((await response.json()).error.code).toBe('model_not_found')
      })
      expect(seen).toEqual([])
      expect(logs).toEqual([])
    }
  )

  test.each([
    'gemini/../../v1/files',
    'gemini/x/../y',
    'gemini/a..b',
    'gemini/x?alt=sse',
    'gemini/x#y',
    'gemini/x%2e%2e',
    'claude_cli/-p',
    'claude_cli/--dangerously-skip-permissions',
    'openai/a/-b',
    'openai/a b',
    'openai/a\tb',
    'openai/a\nb',
    'openai/a\u0000b',
    'openai/a\u0085b',
    'openai/',
    'openai//x',
    'openai/x/',
    'openai/モデル',
    `openai/${'x'.repeat(300)}`
  ])('refuses %j before asking anyone, passthrough or not', async (model) => {
    for (const setting of [undefined, 'true']) {
      const { ask, seen } = setup()
      await withEnv({ RIALTO_ALLOW_PASSTHROUGH: setting }, async () => {
        const response = await ask(model)
        expect(response.status).toBe(400)
        expect((await response.json()).error.code).toBe('invalid_request')
      })
      expect(seen).toEqual([])
    }
  })

  test('passes on the names vendors really use, when allowed', async () => {
    const { ask, logs } = setup()
    const names = [
      'gpt-6.3-astra',
      'meta-llama/llama-4:free',
      'accounts/fireworks/models/k2',
      'claude@20261001',
      'a_b+c'
    ]
    await withEnv({ RIALTO_ALLOW_PASSTHROUGH: 'true' }, async () => {
      for (const name of names) expect((await (await ask(`openai/${name}`)).text()).includes('"a"')).toBe(true)
    })
    expect(logs.map(({ upstreamModel }) => upstreamModel)).toEqual(names)
  })

  test('a route the operator gave an unusual name still works', async () => {
    const { ask, seen } = setup()
    expect((await ask('team models/fast one')).status).toBe(200)
    expect(seen).toEqual(['a'])
  })
})
