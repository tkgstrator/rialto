import { beforeEach, describe, expect, test } from 'bun:test'
import { type AccessTokenStore, type ClientToken, createClientAuth, isModelAllowed } from '@/core/auth'
import { generateAccessToken } from '@/core/crypto'
import { bareModelName } from '@/core/model-name'
import { createRateLimiter } from '@/core/rate-limit'
import type { GatewayStore } from '@/gateway/router'
import dayjs from '@/lib/dayjs'
import { createServer } from '@/server'
import { sk } from '../synthetic-secrets'
import { withEnv } from './env-vars'

// With an empty route store, a POST that passes clientAuth reaches the router
// and answers 404 (model_not_found), which cleanly distinguishes admission from
// 400/401/403/429 auth refusals.
const LET_IN = 404

const NOW = dayjs('2026-12-29T00:00:00Z').valueOf()
const { plaintext, tokenHash } = generateAccessToken()

const emptyGatewayStore: GatewayStore = {
  findRoute: async () => null,
  listEnabledRoutes: async () => [],
  saveLog: async () => undefined
}

const setup = (overrides: Partial<ClientToken> = {}, storeOverrides: Partial<AccessTokenStore> = {}) => {
  const token: ClientToken = {
    id: 'token',
    name: 'test',
    restrictModels: false,
    allowedModels: [],
    rpmLimit: null,
    tpmLimit: null,
    expiresAt: null,
    ...overrides
  }
  const uses: string[] = []
  const limiter = createRateLimiter(() => NOW)
  const store: AccessTokenStore = {
    findByHash: async (hash) => (hash === tokenHash ? token : null),
    recordUse: async (id) => {
      uses.push(id)
    },
    ...storeOverrides
  }
  const app = createServer({
    clientAuth: createClientAuth({ store, limiter, now: () => NOW }),
    gateway: { store: emptyGatewayStore }
  })
  const post = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
    app.request(path, { method: 'POST', headers: { authorization: `Bearer ${plaintext}`, ...headers }, body })
  const call = (model: string) =>
    post('/v1/chat/completions', JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }))
  return { app, limiter, uses, post, call }
}

describe('client tokens', () => {
  test.each([
    ['Authorization', { authorization: `Bearer ${plaintext}` }, ''],
    ['x-api-key', { 'x-api-key': plaintext }, ''],
    ['x-goog-api-key', { 'x-goog-api-key': plaintext }, ''],
    ['?key=', {}, `?key=${plaintext}`]
  ])('are accepted in %s', async (_name, headers, query) => {
    const { app, uses } = setup()
    const response = await app.request(`/v1/models${query}`, { headers: { ...headers } })
    expect(response.status).toBe(200)
    expect(uses).toEqual(['token'])
  })

  test.each([
    ['nothing', {}],
    ['an unknown token', { authorization: `Bearer ${generateAccessToken().plaintext}` }],
    ['another scheme', { authorization: `Basic ${plaintext}` }],
    ['a vendor key', { 'x-api-key': sk('ant', 'api03', 'something') }]
  ])('%s is refused with 401', async (_name, headers) => {
    const { app, uses } = setup()
    expect((await app.request('/v1/models', { headers: { ...headers } })).status).toBe(401)
    expect(uses).toEqual([])
  })

  test('an expired token is refused from the moment it expires', async () => {
    expect((await setup({ expiresAt: dayjs(NOW).toDate() }).call('m')).status).toBe(401)
    expect((await setup({ expiresAt: dayjs(NOW + 1).toDate() }).call('m')).status).toBe(LET_IN)
  })

  test('a database failure refuses with 503 and does not leak its message', async () => {
    const { call } = setup({}, { findByHash: () => Promise.reject(new Error('postgres.internal refused')) })
    const response = await call('m')
    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain('postgres.internal')
  })

  test('failing to record the use does not fail the request', async () => {
    const { call } = setup({}, { recordUse: () => Promise.reject(new Error('down')) })
    expect((await call('m')).status).toBe(LET_IN)
  })
})

describe('model restriction', () => {
  const restricted = { restrictModels: true, allowedModels: ['allowed'] }

  test('admits listed models and refuses others with 403', async () => {
    const { call } = setup(restricted)
    expect((await call('allowed')).status).toBe(LET_IN)
    expect((await call('other')).status).toBe(403)
  })

  test('reads the model from the path on the Gemini surface, not from the body', async () => {
    const { post } = setup(restricted)
    const geminiBody = JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] })
    expect((await post('/v1beta/models/allowed:generateContent', geminiBody)).status).toBe(LET_IN)
    const body = JSON.stringify({ model: 'allowed', contents: [{ parts: [{ text: 'hi' }] }] })
    expect((await post('/v1beta/models/other:generateContent', body)).status).toBe(403)
    expect((await post('/v1beta/elsewhere', body)).status).toBe(400)
  })

  test('parses colon-containing model names on /v1beta using the last colon', async () => {
    const geminiBody = JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] })
    const { post: postColonAllowed } = setup({ restrictModels: true, allowedModels: ['llama3:8b'] })
    expect((await postColonAllowed('/v1beta/models/llama3:8b:generateContent', geminiBody)).status).toBe(LET_IN)
    expect((await postColonAllowed('/v1beta/models/llama3%3A8b:generateContent', geminiBody)).status).toBe(LET_IN)
    expect((await postColonAllowed('/v1beta/models/llama3:70b:generateContent', geminiBody)).status).toBe(403)

    const { post: postPrefixOnly } = setup({ restrictModels: true, allowedModels: ['llama3'] })
    expect((await postPrefixOnly('/v1beta/models/llama3:8b:generateContent', geminiBody)).status).toBe(403)
  })

  test('reads multipart forms, and refuses one that names two models', async () => {
    const { post } = setup(restricted)
    const form = (...models: string[]) => {
      const data = new FormData()
      for (const model of models) data.append('model', model)
      data.append('prompt', 'edit')
      data.append('image', new File([new Uint8Array([1])], 'a.png', { type: 'image/png' }))
      return data
    }
    expect((await post('/v1/images/edits', form('allowed'))).status).toBe(LET_IN)
    expect((await post('/v1/images/edits', form('other'))).status).toBe(403)
    expect((await post('/v1/images/edits', form('other', 'allowed'))).status).toBe(400)
  })

  test.each(['{}', '{"model":""}', '{"model":1}', 'not json', ''])('refuses the body %p with 400', async (body) => {
    expect((await setup(restricted).post('/v1/messages', body)).status).toBe(400)
  })

  test('an empty list allows nothing, and an unrestricted token ignores its list', () => {
    expect(isModelAllowed({ restrictModels: true, allowedModels: [] }, 'm')).toBe(false)
    expect(isModelAllowed({ restrictModels: false, allowedModels: ['x'] }, 'm')).toBe(true)
    expect(isModelAllowed({ restrictModels: true, allowedModels: ['m'] }, 'models/m')).toBe(true)
    expect(bareModelName('models/gemini-2.5-pro')).toBe('gemini-2.5-pro')
    expect(bareModelName('gemini-2.5-pro')).toBe('gemini-2.5-pro')
    expect(bareModelName('models/')).toBe('models/')
  })
})

describe('rate limits', () => {
  test('answer 429 with retry-after, and leave GETs alone', async () => {
    const { app, call } = setup({ rpmLimit: 1 })
    expect((await call('m')).status).toBe(LET_IN)
    const refused = await call('m')
    expect(refused.status).toBe(429)
    expect(refused.headers.get('retry-after')).toBe('60')
    const listing = await app.request('/v1/models', { headers: { authorization: `Bearer ${plaintext}` } })
    expect(listing.status).toBe(200)
  })

  test('a request refused for tokens does not use up a request', async () => {
    const { limiter, call } = setup({ rpmLimit: 1, tpmLimit: 100 })
    limiter.recordTokens('token', 100)
    expect((await call('m')).status).toBe(429)
    expect(limiter.checkAndConsumeRpm('token', 1)).toEqual({ allowed: true })
  })
})

describe('error envelopes', () => {
  test.each([
    ['/v1/messages', { type: 'error', error: { type: 'authentication_error' } }],
    ['/v1/chat/completions', { error: { type: 'invalid_request_error', code: 'invalid_api_key' } }],
    ['/v1beta/models/m:generateContent', { error: { code: 401, status: 'UNAUTHENTICATED' } }]
  ])('%s answers in its own SDK format', async (path, expected) => {
    const response = await setup().app.request(path, { method: 'POST' })
    expect(await response.json()).toMatchObject(expected)
  })
})

describe('admin access', () => {
  const peer = (address: string | null) => ({ requestIP: () => (address === null ? null : { address }) })
  const LOCAL = { host: 'localhost:3456' }
  const get = (headers: Record<string, string>, env: unknown = peer('127.0.0.1')) =>
    Promise.resolve(createServer().request('/api/anything', { headers }, { ...Object(env) })).then((r) => r.status)

  beforeEach(() => {
    for (const name of ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'RIALTO_ADMIN_TOKEN', 'RIALTO_TRUST_LOCAL']) {
      expect(process.env[name]).toBeUndefined()
    }
  })

  test('is closed when nothing is configured, even from this machine', async () => {
    expect(await get(LOCAL)).toBe(401)
    expect(await get({ ...LOCAL, authorization: 'Bearer ' })).toBe(401)
    expect(await get({ ...LOCAL, 'cf-access-jwt-assertion': 'a.b.c' })).toBe(401)
  })

  test('takes RIALTO_ADMIN_TOKEN, and never a client token', async () => {
    await withEnv({ RIALTO_ADMIN_TOKEN: 'admin-secret' }, async () => {
      expect(await get({ authorization: 'Bearer admin-secret' })).toBe(LET_IN)
      expect(await get({ authorization: 'Bearer wrong' })).toBe(401)
      expect(await get({ authorization: `Bearer ${plaintext}` })).toBe(401)
    })
  })

  test('half a Cloudflare Access configuration admits nobody', async () => {
    await withEnv({ ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com' }, async () => {
      expect(await get({ 'cf-access-jwt-assertion': 'a.b.c' })).toBe(401)
    })
  })

  test('RIALTO_TRUST_LOCAL must be exactly "true"', async () => {
    for (const value of ['1', 'yes', 'TRUE', 'false']) {
      await withEnv({ RIALTO_TRUST_LOCAL: value }, async () => expect(await get(LOCAL)).toBe(401))
    }
  })

  test('RIALTO_TRUST_LOCAL admits loopback requests only', async () => {
    await withEnv({ RIALTO_TRUST_LOCAL: 'true' }, async () => {
      expect(await get(LOCAL)).toBe(LET_IN)
      expect(await get({ host: '[::1]:3456' }, peer('::1'))).toBe(LET_IN)
      expect(await get({ host: '127.0.0.1:3456' }, peer('::ffff:127.0.0.1'))).toBe(LET_IN)
      expect(await get({ ...LOCAL, origin: 'http://localhost:16175' })).toBe(LET_IN)
      expect(await get(LOCAL, { incoming: { socket: { remoteAddress: '127.0.0.1' } } })).toBe(LET_IN)
    })
  })

  test('RIALTO_TRUST_LOCAL refuses everything that only looks local', async () => {
    await withEnv({ RIALTO_TRUST_LOCAL: 'true' }, async () => {
      expect(await get(LOCAL, peer('192.168.1.20'))).toBe(401)
      expect(await get(LOCAL, peer(null))).toBe(401)
      expect(await get(LOCAL, {})).toBe(401)
      expect(await get({ host: 'rialto.example.com' })).toBe(401)
      expect(await get({ host: 'localhost.example.com' })).toBe(401)
      expect(await get({ ...LOCAL, 'x-forwarded-for': '203.0.113.9' })).toBe(401)
      expect(await get({ ...LOCAL, 'cf-ray': 'abc' })).toBe(401)
      expect(await get({ ...LOCAL, origin: 'https://evil.example' })).toBe(401)
      expect(await get({ ...LOCAL, origin: 'null' })).toBe(401)
    })
  })
})

test('/health needs no credential', async () => {
  const response = await setup().app.request('/health')
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ status: 'ok' })
})
