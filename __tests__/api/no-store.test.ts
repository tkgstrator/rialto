/** Nothing under /api may be kept by a browser or a proxy, refusals included. */
import { describe, expect, test } from 'bun:test'
import type { UsageStore } from '@/api/admin/usage'
import { ADMIN_FAILURES_PER_MINUTE } from '@/core/auth'
import { createServer } from '@/server'
import { withEnv } from '../core/env-vars'
import { claudeKey, setup } from './admin-helpers'

const cacheOf = (response: Response): [number, string | null] => [
  response.status,
  response.headers.get('cache-control')
]

describe('the admin API', () => {
  test.each(['/accounts', '/tokens', '/models', '/usage/overview', '/usage/logs', '/accounts/harnesses'])(
    'GET %s',
    async (path) => {
      expect(cacheOf(await setup().call('GET', path))).toEqual([200, 'no-store'])
    }
  )

  test('writes and their refusals', async () => {
    const { call } = setup()
    expect(cacheOf(await call('POST', '/accounts', claudeKey))).toEqual([201, 'no-store'])
    expect(cacheOf(await call('POST', '/accounts', claudeKey))).toEqual([409, 'no-store'])
    expect(cacheOf(await call('POST', '/accounts', {}))).toEqual([400, 'no-store'])
    expect(cacheOf(await call('DELETE', '/accounts/nope'))).toEqual([404, 'no-store'])
  })
})

describe('the whole server', () => {
  const ADMIN = { authorization: 'Bearer admin-secret' }
  const failing: UsageStore = {
    aggregate: async () => [],
    listLogs: async () => {
      throw new Error('down')
    }
  }

  test('what never reaches the admin API: 401, 404, 429 and 500', async () => {
    await withEnv({ RIALTO_ADMIN_TOKEN: 'admin-secret' }, async () => {
      const app = createServer({ admin: { usage: failing } })
      const ask = async (path: string, headers: Record<string, string> = {}) =>
        cacheOf(await app.request(path, { headers }))
      for (const path of ['/api/accounts', '/api/tokens', '/api/usage/overview']) {
        expect(await ask(path)).toEqual([401, 'no-store'])
      }
      expect(await ask('/api/nothing', ADMIN)).toEqual([404, 'no-store'])
      expect(await ask('/api/usage/logs', ADMIN)).toEqual([500, 'no-store'])
      const wrong = { authorization: 'Bearer wrong' }
      for (const _ of Array.from({ length: ADMIN_FAILURES_PER_MINUTE })) await ask('/api/tokens', wrong)
      expect(await ask('/api/tokens', wrong)).toEqual([429, 'no-store'])
    })
  })

  test('other endpoints keep their own policy', async () => {
    expect((await createServer().request('/health')).headers.get('cache-control')).toBeNull()
  })
})
