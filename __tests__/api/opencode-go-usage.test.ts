import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { OpenAPIHono } from '@hono/zod-openapi'
import { providerByNameRoute } from '../../src/api/providers/[name]/route'
import { getPrismaClient } from '../../src/db/client'
import { OPENCODE_GO_DEFAULTS } from '../../src/shared/data'
import { HAS_DB, teardownPrisma } from '../db/helpers'

const name = 'opencode-go-key-1234567890abcdef1234567890abcdef'
const url = `/api/providers/${name}/opencode-go-usage`
const usage = {
  rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-17T12:00:00Z' },
  weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-21T00:00:00Z' },
  monthly: { status: 'ok', percent: 50, resetsAt: '2027-01-01T00:00:00Z' }
}

describe.skipIf(!HAS_DB)('OpenCode Go allowance endpoint', () => {
  afterAll(teardownPrisma)

  test('uses the selected connection key and returns only allowance details', async () => {
    const db = getPrismaClient()
    await db.provider.create({
      data: { name, apiBaseUrl: OPENCODE_GO_DEFAULTS.baseUrl, authMode: 'api_key', apiKey: 'test-go-key' }
    })
    const upstream = spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe('https://opencode.ai/inference/go/v1/usage')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-go-key')
      expect(init?.redirect).toBe('error')
      return Response.json({ usage, unexpected: 'upstream-private-field' })
    })
    try {
      const app = new OpenAPIHono().route('/', providerByNameRoute)
      const response = await app.request(url)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({ status: 'ok', usage })
      upstream.mockImplementation(async () => new Response('upstream-private-error', { status: 401 }))
      expect(await (await app.request(url)).json()).toEqual({ status: 'invalid_key' })
      upstream.mockImplementation(async () => new Response('upstream-private-error', { status: 403 }))
      expect(await (await app.request(url)).json()).toEqual({ status: 'subscription_required' })
      upstream.mockImplementation(async () => Response.json({ usage: {} }))
      expect(await (await app.request(url)).json()).toEqual({ status: 'unavailable' })
      await db.provider.update({ where: { name }, data: { apiKey: null } })
      expect(await (await app.request(url)).json()).toEqual({ status: 'missing_key' })
      expect((await app.request('/api/providers/opencode-console/opencode-go-usage')).status).toBe(404)
      expect(upstream).toHaveBeenCalledTimes(4)
    } finally {
      upstream.mockRestore()
      await db.provider.delete({ where: { name } })
    }
  })
})
