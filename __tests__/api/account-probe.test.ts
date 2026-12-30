/** POST /api/accounts/:id/probe for accounts with an API key. */
import { afterEach, describe, expect, test } from 'bun:test'
import type { AccountRecord } from '@/api/admin/accounts'
import { ProbeResultSchema } from '@/app/api-schemas'
import { createAccountPool } from '@/core/account-pool'
import type { ApiKeyVendor } from '@/core/vendors'
import dayjs from '@/lib/dayjs'
import { withEnv } from '../core/env-vars'
import { sk } from '../synthetic-secrets'
import { NOW, read, setup } from './admin-helpers'

const KEY = sk('test', 'probe', 'key')

const running: { stop: (force: boolean) => unknown }[] = []
afterEach(() => {
  for (const server of running.splice(0)) server.stop(true)
})

const startVendor = (answer: () => Response | Promise<Response>) => {
  const asked: { path: string; method: string; headers: Headers }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      const { pathname, search } = new URL(request.url)
      asked.push({ path: `${pathname}${search}`, method: request.method, headers: request.headers })
      return answer()
    }
  })
  running.push(server)
  return { asked, url: `http://127.0.0.1:${server.port}` }
}

const withAccount = async (vendor: ApiKeyVendor, baseUrl: string, changes: Partial<AccountRecord> = {}) => {
  const admin = setup()
  const body = { kind: 'api_key', name: 'one', vendor, apiKey: KEY, baseUrl: 'https://proxy.example.com/v1' }
  const { account } = await (await admin.call('POST', '/accounts', body)).json()
  const id: string = account.id
  // Past the check at saving, which wants https and a public host.
  admin.accounts.put({ ...admin.accounts.get(id), baseUrl, ...changes })
  const probe = () => admin.call('POST', `/accounts/${id}/probe`, {})
  return { ...admin, id, probe }
}

describe('a key the vendor takes', () => {
  test.each<[ApiKeyVendor, string, string, string, string]>([
    ['openai', '/v1', '/v1/models', 'authorization', `Bearer ${KEY}`],
    ['openai_compat', '/v1/', '/v1/models', 'authorization', `Bearer ${KEY}`],
    ['anthropic', '/v1', '/v1/models?limit=1', 'x-api-key', KEY],
    ['gemini', '/v1beta', '/v1beta/models?pageSize=1', 'x-goog-api-key', KEY]
  ])('%s: is live', async (vendor, prefix, path, header, value) => {
    const { asked, url } = startVendor(() => Response.json({ data: [] }))
    const { probe } = await withAccount(vendor, `${url}${prefix}`, { authStatus: 'invalid', authError: 'old' })
    const response = await probe()
    expect(response.status).toBe(200)
    const { account, probe: result } = await read(ProbeResultSchema, response)
    expect(result).toEqual({ auth: { state: 'live' }, quota: null })
    expect(account).toMatchObject({
      authStatus: 'live',
      authError: null,
      authCheckedAt: dayjs(NOW).toISOString()
    })
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ path, method: 'GET' })
    expect(asked[0].headers.get(header)).toBe(value)
  })

  test('a local server without a key is not sent one', async () => {
    const { asked, url } = startVendor(() => Response.json({ data: [] }))
    const { probe } = await withAccount('openai_compat', `${url}/v1`, { secretEnc: null })
    expect((await read(ProbeResultSchema, await probe())).account.authStatus).toBe('live')
    expect(asked[0].headers.get('authorization')).toBeNull()
  })
})

describe('a key the vendor refuses', () => {
  test.each([401, 403])('HTTP %i naming the key makes the account invalid, without repeating it', async (status) => {
    const { url } = startVendor(() => Response.json({ error: { message: `Incorrect API key: ${KEY}` } }, { status }))
    const { probe, accounts, id } = await withAccount('openai', `${url}/v1`)
    const response = await probe()
    expect(await response.clone().text()).not.toContain(KEY)
    const { account, probe: result } = await read(ProbeResultSchema, response)
    expect(result.auth.state).toBe('invalid')
    expect(account).toMatchObject({ authStatus: 'invalid', authCheckedAt: dayjs(NOW).toISOString() })
    expect(account.authError).toStartWith(`HTTP ${status}: Incorrect API key`)
    expect(accounts.get(id).authStatus).toBe('invalid')
  })

  test('a 401 needs no explanation', async () => {
    const { url } = startVendor(() => new Response(null, { status: 401 }))
    const { probe } = await withAccount('openai', `${url}/v1`)
    expect((await read(ProbeResultSchema, await probe())).account).toMatchObject({ authStatus: 'invalid' })
  })

  test.each([
    { error: { message: 'Forbidden', code: 'invalid_api_key' } },
    { error: { code: 403, message: 'API key not valid. Please pass a valid API key.' } }
  ])('a 403 that says it is the key: %j', async (body) => {
    const { url } = startVendor(() => Response.json(body, { status: 403 }))
    const { probe } = await withAccount('openai_compat', `${url}/v1`)
    expect((await read(ProbeResultSchema, await probe())).account).toMatchObject({ authStatus: 'invalid' })
  })

  test('Google says so with a 400', async () => {
    const message = 'API key not valid. Please pass a valid API key.'
    const { url } = startVendor(() => Response.json({ error: { code: 400, message } }, { status: 400 }))
    const { probe } = await withAccount('gemini', `${url}/v1beta`)
    expect((await read(ProbeResultSchema, await probe())).account).toMatchObject({ authStatus: 'invalid' })
  })
})

describe('a key that may not list models', () => {
  const message = 'You have insufficient permissions for this operation. Missing scopes: api.model.read.'

  test('stays in use: the 403 is shown, but is not about the key', async () => {
    const { url } = startVendor(() => Response.json({ error: { message } }, { status: 403 }))
    const { probe, accounts, id } = await withAccount('openai', `${url}/v1`, { authStatus: 'live' })
    const { account, probe: result } = await read(ProbeResultSchema, await probe())
    expect(result.auth).toEqual({ state: 'unknown', reason: `HTTP 403: ${message}` })
    expect(account).toMatchObject({ authStatus: 'unknown', enabled: true, cooldownUntil: null })

    const stored = { ...accounts.get(id), createdAt: dayjs(NOW).toDate() }
    const pool = createAccountPool({
      listEnabled: async () => [stored],
      saveCooldown: async () => undefined,
      saveInvalid: async () => undefined
    })
    expect((await pool.selectAccountsForVendor('openai')).map((selected) => selected.id)).toEqual([id])
  })
})

describe('a check that fails', () => {
  test.each([404, 429, 500])('HTTP %i says nothing about the key, and is shown', async (status) => {
    const { url } = startVendor(() => new Response('try later', { status }))
    const { probe } = await withAccount('openai', `${url}/v1`, { authStatus: 'live' })
    const { account, probe: result } = await read(ProbeResultSchema, await probe())
    expect(result.auth).toEqual({ state: 'unknown', reason: `HTTP ${status}: try later` })
    expect(account).toMatchObject({ authStatus: 'unknown', authError: `HTTP ${status}: try later` })
  })

  test('does not put a refused key back to use', async () => {
    const { url } = startVendor(() => new Response(null, { status: 503 }))
    const refused = { authStatus: 'invalid', authError: 'refused' } as const
    const { probe } = await withAccount('openai', `${url}/v1`, refused)
    const { account, probe: result } = await read(ProbeResultSchema, await probe())
    expect(result.auth).toEqual({ state: 'unknown', reason: 'HTTP 503' })
    expect(account).toMatchObject(refused)
  })

  test('a base URL on a private address is not connected to', async () => {
    const { asked, url } = startVendor(() => Response.json({ data: [] }))
    await withEnv({ RIALTO_ALLOW_PRIVATE_UPSTREAMS: undefined }, async () => {
      const { probe } = await withAccount('openai_compat', `${url}/v1`)
      const { account, probe: result } = await read(ProbeResultSchema, await probe())
      expect(result.auth.state).toBe('unknown')
      expect(account.authError).toContain('RIALTO_ALLOW_PRIVATE_UPSTREAMS=true')
    })
    expect(asked).toHaveLength(0)
  })

  test('nor is a metadata service, whatever the settings', async () => {
    const { probe } = await withAccount('openai_compat', 'http://169.254.169.254/v1')
    const { account } = await read(ProbeResultSchema, await probe())
    expect(account).toMatchObject({ authStatus: 'unknown' })
    expect(account.authError).toContain('metadata')
  })
})

test('the verdict on a key that was replaced meanwhile is dropped', async () => {
  const late: { replace: () => void } = { replace: () => undefined }
  const { url } = startVendor(() => {
    late.replace()
    return new Response(null, { status: 401 })
  })
  const { probe, accounts, id } = await withAccount('openai', `${url}/v1`)
  late.replace = () => void accounts.put({ ...accounts.get(id), version: accounts.get(id).version + 1 })
  expect((await probe()).status).toBe(409)
  expect(accounts.get(id)).toMatchObject({ authStatus: 'unknown', authError: null })
})
