import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { OpenAPIHono } from '@hono/zod-openapi'
import { providersRoute } from '../../src/api/providers/route'
import { getPrismaClient } from '../../src/db/client'
import {
  OPENCODE_CONSOLE_DEFAULTS,
  OPENCODE_CONSOLE_VENDOR,
  OPENCODE_GO_DEFAULTS,
  OPENCODE_GO_VENDOR
} from '../../src/shared/data'
import { HAS_DB, resetDbTables, teardownPrisma } from '../db/helpers'

describe.skipIf(!HAS_DB)('OpenCode catalog signup', () => {
  afterAll(teardownPrisma)

  test.each([
    [OPENCODE_CONSOLE_VENDOR, OPENCODE_CONSOLE_DEFAULTS],
    [OPENCODE_GO_VENDOR, OPENCODE_GO_DEFAULTS]
  ])('registers %s and imports paid chat models with prices', async (vendor, defaults) => {
    await resetDbTables()
    const prisma = getPrismaClient()
    await prisma.provider.create({ data: { name: 'opencode', apiBaseUrl: 'https://custom.example/v1' } })
    const paid = {
      id: 'opencode-paid',
      type: 'chat',
      cost: { text: { input: { price: 3, cache: { read: 0.3 } }, output: { price: 15 } } },
      limit: { context: 200_000 }
    }
    const upstream = spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(String(input)).toBe(defaults.modelsEndpoint)
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-opencode-key')
      return Response.json({
        data: [
          paid,
          { ...paid, id: 'opencode-image', type: 'image' },
          { ...paid, id: 'opencode-free', cost: { text: { input: { price: 0 }, output: { price: 0 } } } }
        ]
      })
    })
    try {
      const app = new OpenAPIHono().route('/', providersRoute)
      const response = await app.request('/api/providers/api-keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: vendor,
          api_base_url: defaults.baseUrl,
          api_key: 'test-opencode-key',
          auth_mode: 'api_key',
          enabled: true,
          models: []
        })
      })
      expect(response.status).toBe(201)
      const entry = await prisma.provider.findUniqueOrThrow({
        where: { name: vendor },
        include: { models: true }
      })
      expect(entry.apiBaseUrl).toBe(defaults.baseUrl)
      expect(entry.apiStyle).toBe('openai_chat')
      expect(entry.models).toMatchObject([
        { name: paid.id, enabled: false, inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3, contextWindow: 200_000 }
      ])
      expect((await prisma.provider.findUniqueOrThrow({ where: { name: 'opencode' } })).apiBaseUrl).toBe(
        'https://custom.example/v1'
      )
      expect(upstream).toHaveBeenCalledTimes(1)
    } finally {
      upstream.mockRestore()
      await resetDbTables()
    }
  })
})
