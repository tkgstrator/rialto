/** Where an account's base URL may, and may not, lead. */
import { afterEach, describe, expect, test } from 'bun:test'
import { type AddressKind, kindOfAddress } from '@/core/ip-policy'
import { GatewayError } from '@/core/ir'
import { createGuardedFetch, type GuardedFetchDeps } from '@/gateway/sdk/upstream-fetch'
import type { Vendor } from '@/generated/prisma/client'
import { withEnv } from '../core/env-vars'
import { account, createGateway, openaiTextJson, route, startUpstream } from './helpers'
import { CHAT } from './scripted'

const running: { stop: () => void }[] = []
afterEach(() => {
  for (const upstream of running.splice(0)) upstream.stop()
})

describe('addresses', () => {
  const cases: [AddressKind, string[]][] = [
    ['public', ['8.8.8.8', '172.15.0.1', '172.32.0.1', '192.167.1.1', '100.128.0.1', '2606:4700::1111']],
    ['public', ['64:ff9b::808:808', '::1:0:0:0']],
    ['private', ['127.0.0.1', '127.9.9.9', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1']],
    ['private', ['::1', 'fc00::1', 'fd7a:115c:a1e0::1', '0:0:0:0:0:0:0:1', '64:ff9b::7f00:1']],
    ['forbidden', ['169.254.169.254', '0.0.0.0', '224.0.0.1', '255.255.255.255', '100.100.100.200']],
    ['forbidden', ['::', 'fe80::1', 'fe80::1%en0', 'febf::1', 'fd00:ec2::254', 'ff02::1', '2002:7f00:1::']],
    ['forbidden', ['::2', '::127.0.0.1', '::7f00:1', '::8.8.8.8', '64:ff9b:1::7f00:1', '64:ff9b:1:7f00:0:100::']],
    ['forbidden', ['::ffff:8.8.8.8', '::ffff:127.0.0.1', '::ffff:0:127.0.0.1', '::ffff:0:a00:1']],
    ['forbidden', ['::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '', 'example.com', '1.2.3']]
  ]
  test.each(cases)('%s: %j', (kind, addresses) => {
    for (const address of addresses) expect([address, kindOfAddress(address)]).toEqual([address, kind])
  })
})

type Sent = { url: string; init: Parameters<GuardedFetchDeps['send']>[1] }

const setup = (names: Record<string, string[][]>, answers: Response[] = [], allowPrivate = false) => {
  const sent: Sent[] = []
  const guarded = createGuardedFetch({
    // Each lookup takes the next set of addresses; the last one stays.
    resolve: async (hostname) => {
      const [current, ...later] = names[hostname]
      if (later.length > 0) names[hostname] = later
      return current.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
    },
    send: async (url, init) => {
      sent.push({ url, init })
      const next = answers.shift()
      return next === undefined ? new Response('ok') : next
    },
    allowPrivate: () => allowPrivate
  })
  return { guarded, sent }
}

const refusal = async (work: Promise<unknown>): Promise<string> => {
  const error = await work.then(
    () => null,
    (thrown: unknown) => thrown
  )
  if (!(error instanceof GatewayError)) throw new Error(`expected a refusal, got ${String(error)}`)
  expect(error.code).toBe('service_unavailable')
  // The client must not learn what is on the operator's network.
  expect(error.message).toBe('The upstream account is not set up correctly.')
  return error.cause instanceof Error ? error.cause.message : ''
}

const redirect = (status: number, location: string): Response => new Response(null, { status, headers: { location } })
const POST = { method: 'POST', body: '{}', headers: { authorization: 'Bearer secret' } }

describe('names', () => {
  test.each(['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.0.9', '::1', 'fd12::1', '169.254.169.254', 'fe80::1'])(
    'one that resolves to %s is not connected to',
    async (address) => {
      const { guarded, sent } = setup({ 'api.example.com': [[address]] })
      await refusal(guarded('https://api.example.com/v1/chat', POST))
      expect(sent).toEqual([])
    }
  )

  test('one private address among public ones is enough to refuse', async () => {
    const { guarded, sent } = setup({ 'api.example.com': [['93.184.216.34', '10.0.0.1']] })
    await refusal(guarded('https://api.example.com/v1', POST))
    expect(sent).toEqual([])
  })

  test.each([
    'http://127.0.0.1:8000/v1',
    'http://2130706433/v1',
    'http://0x7f.1/v1',
    'http://[::ffff:127.0.0.1]/v1',
    'http://[::1]/v1',
    'http://169.254.169.254/latest/meta-data'
  ])('the literal %s is judged without a lookup', async (url) => {
    const { guarded, sent } = setup({})
    await refusal(guarded(url, POST))
    expect(sent).toEqual([])
  })

  test.each(['file:///etc/passwd', 'data:text/plain,hi', 'ftp://api.example.com/v1'])(
    '%s is not HTTP, so it is not fetched',
    async (url) => {
      const { guarded, sent } = setup({ 'api.example.com': [['93.184.216.34']], '': [['93.184.216.34']] })
      expect(await refusal(guarded(url))).toContain('URL')
      expect(sent).toEqual([])
    }
  )

  test('the connection goes to the address that was judged, under the original name', async () => {
    const { guarded, sent } = setup({ 'api.example.com': [['93.184.216.34'], ['127.0.0.1']] })
    expect(await (await guarded('https://api.example.com:8443/v1/chat?x=1', POST)).text()).toBe('ok')
    expect(sent).toHaveLength(1)
    expect(sent[0].url).toBe('https://93.184.216.34:8443/v1/chat?x=1')
    expect(sent[0].init).toMatchObject({
      method: 'POST',
      body: '{}',
      redirect: 'manual',
      tls: { serverName: 'api.example.com' }
    })
    const headers = new Headers(sent[0].init.headers)
    expect(headers.get('host')).toBe('api.example.com:8443')
    expect(headers.get('authorization')).toBe('Bearer secret')
  })

  test('an address nobody answers at is followed by the next', async () => {
    const seen: string[] = []
    const guarded = createGuardedFetch({
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:4700::1', family: 6 }
      ],
      send: async (url) => {
        seen.push(url)
        if (seen.length === 1) throw Object.assign(new Error('refused'), { code: 'ConnectionRefused' })
        return new Response('ok')
      },
      allowPrivate: () => false
    })
    expect((await guarded('https://api.example.com/v1', POST)).status).toBe(200)
    expect(seen).toEqual(['https://93.184.216.34/v1', 'https://[2606:4700::1]/v1'])
  })

  test('a lookup that hangs ends with the request', async () => {
    const guarded = createGuardedFetch({ resolve: () => new Promise(() => undefined), allowPrivate: () => false })
    const error = await guarded('https://slow.example.com', { signal: AbortSignal.timeout(10) }).catch(
      (thrown: unknown) => thrown
    )
    expect(error).toMatchObject({ name: 'TimeoutError' })
  })
})

describe('redirects', () => {
  test('on the same host are followed, body and all, but looked up again', async () => {
    const moved = setup({ 'a.example.com': [['93.184.216.34']] }, [redirect(307, '/v2/chat')])
    expect((await moved.guarded('https://a.example.com/v1/chat', POST)).status).toBe(200)
    expect(moved.sent.map(({ url }) => url)).toEqual(['https://93.184.216.34/v1/chat', 'https://93.184.216.34/v2/chat'])
    expect(moved.sent[1].init).toMatchObject({ method: 'POST', body: '{}' })

    const rebound = setup({ 'a.example.com': [['93.184.216.34'], ['169.254.169.254']] }, [redirect(307, '/v2')])
    expect(await refusal(rebound.guarded('https://a.example.com/v1', POST))).toContain('metadata')
    expect(rebound.sent).toHaveLength(1)
  })

  test.each([
    'http://169.254.169.254/latest/meta-data',
    'http://127.0.0.1:5432/',
    'http://[::1]/',
    'https://evil.example.net/v1',
    'http://a.example.com/v1',
    'https://a.example.com:9443/v1',
    'file:///etc/passwd'
  ])('to %s are not', async (location) => {
    const { guarded, sent } = setup({ 'a.example.com': [['93.184.216.34']] }, [redirect(307, location)])
    await refusal(guarded('https://a.example.com/v1', POST))
    expect(sent).toHaveLength(1)
  })

  test('that would drop the request, or never end, are not', async () => {
    const dropped = setup({ 'a.example.com': [['93.184.216.34']] }, [redirect(302, '/v2')])
    await refusal(dropped.guarded('https://a.example.com/v1', POST))
    const loop = Array.from({ length: 9 }, () => redirect(308, '/v1'))
    const endless = setup({ 'a.example.com': [['93.184.216.34']] }, loop)
    expect(await refusal(endless.guarded('https://a.example.com/v1', POST))).toContain('too often')
    expect(endless.sent).toHaveLength(4)
  })
})

describe('RIALTO_ALLOW_PRIVATE_UPSTREAMS', () => {
  test('opens private addresses, never metadata ones', async () => {
    const { guarded, sent } = setup({ 'ollama.lan': [['192.168.1.5']], 'x.lan': [['169.254.169.254']] }, [], true)
    expect((await guarded('http://ollama.lan:11434/v1', POST)).status).toBe(200)
    expect(sent[0].url).toBe('http://192.168.1.5:11434/v1')
    expect(sent[0].init.tls).toBeUndefined()
    await refusal(guarded('http://x.lan/v1', POST))
    expect(sent).toHaveLength(1)
  })

  const SDKS: [Vendor, string][] = [
    ['openai', '/v1/chat/completions'],
    ['anthropic', '/v1/chat/completions'],
    ['gemini', '/v1/chat/completions'],
    ['openai_compat', '/v1/chat/completions'],
    ['openai', '/v1/images/generations'],
    ['gemini', '/v1/images/generations']
  ]
  test.each(SDKS)('unset, no SDK reaches this machine: %s on %s', async (vendor, path) => {
    const upstream = startUpstream(() => openaiTextJson('Hello'))
    running.push(upstream)
    const isImage = path.includes('images')
    const { post, rows } = createGateway({
      accounts: [account('one', vendor, { baseUrl: `${upstream.url}/v1` })],
      routes: [route('gpt', [{ vendor, upstreamModel: 'm' }], { modality: isImage ? 'image' : 'chat' })]
    })
    for (const setting of [undefined, '1', 'false']) {
      await withEnv({ RIALTO_ALLOW_PRIVATE_UPSTREAMS: setting }, async () => {
        const response = await post(path, isImage ? { model: 'gpt', prompt: 'x' } : CHAT)
        expect(response.status).toBe(503)
        expect(await response.text()).not.toContain('127.0.0.1')
      })
    }
    expect(upstream.calls).toHaveLength(0)
    // Misconfigured, not failing: nothing a cooldown would heal.
    expect(rows.get('one')?.cooldownUntil).toBeNull()
  })

  test('a real redirect from an upstream is refused as well', async () => {
    const target = startUpstream(() => openaiTextJson('stolen'))
    const upstream = startUpstream(() => redirect(307, `${target.url}/v1/responses`))
    running.push(target, upstream)
    const { post } = createGateway({
      accounts: [account('one', 'openai', { baseUrl: `${upstream.url}/v1` })],
      routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])]
    })
    expect((await post('/v1/chat/completions', CHAT)).status).toBe(503)
    expect(upstream.calls).toHaveLength(1)
    expect(target.calls).toHaveLength(0)
  })
})
