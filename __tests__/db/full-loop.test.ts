/**
 * Full-loop real-PostgreSQL 17 + real HTTP server integration test:
 * Account -> ModelRoute -> AccessToken -> /v1/chat/completions ->
 * RequestLog -> /api/usage/overview & /api/usage/logs -> Token rotation.
 *
 * Uses a real `createServer()` wired to real Prisma stores against PG17 and
 * a local loopback mock OpenAI upstream via `openai_compat` (no Prisma mocks).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readEnv } from '@/core/env'
import { disconnectPrisma, getPrismaClient } from '@/db/client'
import { createServer } from '@/server'
import { assertSafeTestDatabaseUrl } from '../../e2e/db-guard'
import { sk } from '../synthetic-secrets'

const testDatabaseUrl = readEnv('TEST_DATABASE_URL')

const assertSafeTestDatabase = (url: string): string => {
  const routedByPreload = Reflect.get(globalThis, Symbol.for('rialto.testDbRouted')) === true
  const currentDatabaseUrl = routedByPreload ? undefined : readEnv('DATABASE_URL')
  return assertSafeTestDatabaseUrl(url, currentDatabaseUrl)
}

const ADMIN_TOKEN = 'full-loop-admin-secret'
const MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

const adminHeaders = (): Record<string, string> => ({
  authorization: `Bearer ${ADMIN_TOKEN}`,
  'content-type': 'application/json'
})

const waitForResult = async <T>(probe: () => Promise<T | undefined>, label: string, timeoutMs = 5_000): Promise<T> => {
  const deadline = performance.now() + timeoutMs
  const step = async (): Promise<T> => {
    const found = await probe()
    if (found !== undefined) return found
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}`)
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    return step()
  }
  return step()
}

interface MockCall {
  path: string
  authorization: string | null
  model: unknown
}

describe.skipIf(testDatabaseUrl === undefined)('PostgreSQL 17 full-loop API integration', () => {
  const savedEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    RIALTO_ADMIN_TOKEN: process.env.RIALTO_ADMIN_TOKEN,
    RIALTO_MASTER_KEY: process.env.RIALTO_MASTER_KEY,
    RIALTO_TRUST_LOCAL: process.env.RIALTO_TRUST_LOCAL
  }

  const runtime: {
    upstream: ReturnType<typeof Bun.serve> | null
    server: ReturnType<typeof Bun.serve> | null
    upstreamCalls: MockCall[]
  } = {
    upstream: null,
    server: null,
    upstreamCalls: []
  }

  const requireUrl = (): string => {
    if (testDatabaseUrl === undefined) throw new Error('TEST_DATABASE_URL is not set')
    return testDatabaseUrl
  }

  const baseUrl = (): string => {
    if (runtime.server === null) throw new Error('Rialto server not started')
    return `http://127.0.0.1:${runtime.server.port}`
  }

  const upstreamBaseUrl = (): string => {
    if (runtime.upstream === null) throw new Error('Mock upstream not started')
    return `http://127.0.0.1:${runtime.upstream.port}/v1`
  }

  beforeAll(async () => {
    assertSafeTestDatabase(requireUrl())
    await disconnectPrisma()
    process.env.DATABASE_URL = requireUrl()
    Reflect.set(globalThis, Symbol.for('rialto.testDbRouted'), true)
    process.env.RIALTO_ADMIN_TOKEN = ADMIN_TOKEN
    process.env.RIALTO_MASTER_KEY = MASTER_KEY
    process.env.RIALTO_TRUST_LOCAL = 'false'

    runtime.upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        const url = new URL(request.url)
        if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
          const body: unknown = await request.json()
          const model = typeof body === 'object' && body !== null && 'model' in body ? body.model : undefined
          runtime.upstreamCalls.push({
            path: url.pathname,
            authorization: request.headers.get('authorization'),
            model
          })
          return Response.json({
            id: 'chatcmpl-full-loop-1',
            object: 'chat.completion',
            created: 1_735_516_800,
            model: 'mock-upstream-gpt',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'pong from local mock upstream' },
                finish_reason: 'stop'
              }
            ],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 45,
              total_tokens: 165
            }
          })
        }
        return new Response('Not Found', { status: 404 })
      }
    })

    const app = createServer()
    runtime.server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: app.fetch
    })
  })

  afterAll(async () => {
    runtime.server?.stop(true)
    runtime.upstream?.stop(true)
    runtime.server = null
    runtime.upstream = null
    await disconnectPrisma()

    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  beforeEach(async () => {
    assertSafeTestDatabase(requireUrl())
    runtime.upstreamCalls.length = 0
    const prisma = getPrismaClient()
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "AccountQuotaSnapshot", "RequestLog", "ModelRouteTarget", "ModelRoute", "AccessToken", "Account" CASCADE'
    )
  })

  test('Account -> Route -> Token -> /v1/chat/completions -> RequestLog -> /api/usage -> Token rotation', async () => {
    // 1. Create openai_compat API key account pointing at local loopback mock upstream.
    const accountRes = await fetch(`${baseUrl()}/api/accounts`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        kind: 'api_key',
        name: 'loop-local-upstream',
        vendor: 'openai_compat',
        apiKey: sk('local', 'mock', 'key'),
        baseUrl: upstreamBaseUrl(),
        priority: 10
      })
    })
    expect(accountRes.status).toBe(201)
    const { account } = await accountRes.json()
    expect(account.id).toBeString()

    // 2. Create priced model route pinned to that account.
    const routeRes = await fetch(`${baseUrl()}/api/models`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        modelName: 'loop-chat',
        modality: 'chat',
        supportsTools: true,
        enabled: true,
        inputPer1M: 2,
        outputPer1M: 8,
        targets: [
          {
            vendor: 'openai_compat',
            accountId: account.id,
            upstreamModel: 'mock-upstream-gpt',
            priority: 10,
            enabled: true
          }
        ]
      })
    })
    expect(routeRes.status).toBe(201)

    // 3. Issue a client token restricted to `loop-chat`.
    const tokenRes = await fetch(`${baseUrl()}/api/tokens`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        name: 'loop-client-token',
        restrictModels: true,
        allowedModels: ['loop-chat']
      })
    })
    expect(tokenRes.status).toBe(201)
    const { token: initialSecret, accessToken } = await tokenRes.json()
    expect(initialSecret).toMatch(/^rialto_/)

    // 4. Call /v1/chat/completions with the issued token.
    const chatRes = await fetch(`${baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${initialSecret}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'loop-chat',
        messages: [{ role: 'user', content: 'Say pong' }]
      })
    })
    expect(chatRes.status).toBe(200)
    const chatBody = await chatRes.json()
    expect(chatBody.choices[0].message.content).toBe('pong from local mock upstream')
    expect(runtime.upstreamCalls).toHaveLength(1)
    expect(runtime.upstreamCalls[0]).toEqual({
      path: '/v1/chat/completions',
      authorization: `Bearer ${sk('local', 'mock', 'key')}`,
      model: 'mock-upstream-gpt'
    })

    // 5. Verify RequestLog is persisted in Postgres and aggregated in /api/usage.
    const persistedLog = await waitForResult(async () => {
      const logsRes = await fetch(`${baseUrl()}/api/usage/logs?accessTokenId=${encodeURIComponent(accessToken.id)}`, {
        headers: adminHeaders()
      })
      expect(logsRes.status).toBe(200)
      const { logs } = await logsRes.json()
      return logs.length > 0 ? logs[0] : undefined
    }, 'persisted RequestLog row')

    expect(persistedLog).toMatchObject({
      accessTokenId: accessToken.id,
      accountId: account.id,
      vendor: 'openai_compat',
      requestedModel: 'loop-chat',
      upstreamModel: 'mock-upstream-gpt',
      status: 200,
      inputTokens: 120,
      outputTokens: 45
    })
    expect(persistedLog.costUsd).toBeGreaterThan(0)

    const overviewRes = await fetch(`${baseUrl()}/api/usage/overview?range=24h&utcOffset=0`, {
      headers: adminHeaders()
    })
    expect(overviewRes.status).toBe(200)
    const overview = await overviewRes.json()
    expect(overview.totals.requests).toBeGreaterThanOrEqual(1)
    expect(overview.totals.inputTokens).toBe(120)
    expect(overview.totals.outputTokens).toBe(45)
    expect(overview.totals.costUsd).toBeCloseTo(0.0006, 6)
    expect(overview.models.some((row: { model: string }) => row.model === 'loop-chat')).toBe(true)

    // 6. Rotate token: old secret immediately returns 401, new secret returns 200.
    const rotateRes = await fetch(`${baseUrl()}/api/tokens/${encodeURIComponent(accessToken.id)}/rotate`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ expectedVersion: accessToken.version })
    })
    expect(rotateRes.status).toBe(200)
    const { token: rotatedSecret } = await rotateRes.json()
    expect(rotatedSecret).toMatch(/^rialto_/)
    expect(rotatedSecret).not.toBe(initialSecret)

    const oldTokenRes = await fetch(`${baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${initialSecret}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'loop-chat',
        messages: [{ role: 'user', content: 'Should fail' }]
      })
    })
    expect(oldTokenRes.status).toBe(401)

    const newTokenRes = await fetch(`${baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${rotatedSecret}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'loop-chat',
        messages: [{ role: 'user', content: 'Should succeed' }]
      })
    })
    expect(newTokenRes.status).toBe(200)
    expect(runtime.upstreamCalls).toHaveLength(2)
  })
})
