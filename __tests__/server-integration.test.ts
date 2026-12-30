import { describe, expect, test } from 'bun:test'
import type { AdminAccountStore } from '@/api/admin/accounts'
import { type AccessTokenStore, type ClientToken, createClientAuth } from '@/core/auth'
import { generateAccessToken } from '@/core/crypto'
import { createRateLimiter } from '@/core/rate-limit'
import type { GatewayStore } from '@/gateway/router'
import type { ModelRoute } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { createServer } from '@/server'
import { withEnv } from './core/env-vars'
import { sk } from './synthetic-secrets'

const NOW = dayjs('2026-12-29T00:00:00Z').valueOf()

const emptyAdminAccountStore = (): AdminAccountStore => ({
  list: async () => [],
  find: async () => null,
  findMany: async () => [],
  create: async () => {
    throw new Error('not implemented in test')
  },
  update: async () => {
    throw new Error('not implemented in test')
  },
  remove: async () => false
})

const mockGatewayStore = (routes: ModelRoute[] = []): GatewayStore => ({
  findRoute: async () => null,
  listEnabledRoutes: async () => routes,
  saveLog: async () => undefined
})

const createAuthedClientServer = (routes: ModelRoute[] = []) => {
  const { plaintext, tokenHash } = generateAccessToken()
  const token: ClientToken = {
    id: 'tok-integration',
    name: 'integration',
    restrictModels: false,
    allowedModels: [],
    rpmLimit: null,
    tpmLimit: null,
    expiresAt: null
  }
  const store: AccessTokenStore = {
    findByHash: async (hash) => (hash === tokenHash ? token : null),
    recordUse: async () => undefined
  }
  const app = createServer({
    clientAuth: createClientAuth({ store, limiter: createRateLimiter(() => NOW), now: () => NOW }),
    gateway: { store: mockGatewayStore(routes) },
    admin: { accounts: emptyAdminAccountStore() }
  })
  return { app, plaintext }
}

describe('server integration', () => {
  test('GET /health responds 200 with ok status and version', async () => {
    const app = createServer()
    const response = await app.request('/health')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'ok', version: expect.any(String) })
  })

  test('GET /v1/models requires a client access token (401 without token)', async () => {
    const app = createServer()
    const response = await app.request('/v1/models')
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({
      error: { type: 'invalid_request_error', code: 'invalid_api_key' }
    })
  })

  test('GET /v1beta/models requires a client access token (401 without token)', async () => {
    const app = createServer()
    const response = await app.request('/v1beta/models')
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({
      error: { code: 401, status: 'UNAUTHENTICATED' }
    })
  })

  test('GET /v1/models and GET /v1beta/models are mounted and return model lists when authorized', async () => {
    const sampleRoute: ModelRoute = {
      id: 'route-1',
      modelName: 'gemini-2.5-pro',
      enabled: true,
      modality: 'chat',
      supportsTools: true,
      version: 0,
      inputPer1M: null,
      outputPer1M: null,
      createdAt: dayjs(NOW).toDate(),
      updatedAt: dayjs(NOW).toDate()
    }
    const { app, plaintext } = createAuthedClientServer([sampleRoute])

    const v1Response = await app.request('/v1/models', {
      headers: { authorization: `Bearer ${plaintext}` }
    })
    expect(v1Response.status).toBe(200)
    expect(await v1Response.json()).toMatchObject({
      object: 'list',
      data: [{ id: 'gemini-2.5-pro', object: 'model', owned_by: 'rialto' }]
    })

    const v1BetaResponse = await app.request('/v1beta/models', {
      headers: { 'x-goog-api-key': plaintext }
    })
    expect(v1BetaResponse.status).toBe(200)
    expect(await v1BetaResponse.json()).toMatchObject({
      models: [{ name: 'models/gemini-2.5-pro', baseModelId: 'gemini-2.5-pro' }]
    })
  })

  test('GET /api/accounts returns 401 without admin auth and 200 with RIALTO_ADMIN_TOKEN Bearer header', async () => {
    const unauthResponse = await createServer().request('/api/accounts')
    expect(unauthResponse.status).toBe(401)

    await withEnv({ RIALTO_ADMIN_TOKEN: 'integration-admin-secret' }, async () => {
      const app = createServer({ admin: { accounts: emptyAdminAccountStore() } })
      const okResponse = await app.request('/api/accounts', {
        headers: { authorization: 'Bearer integration-admin-secret' }
      })
      expect(okResponse.status).toBe(200)
      expect(await okResponse.json()).toEqual({ accounts: [] })
    })
  })

  test('unknown /v1/unknown returns 404 JSON', async () => {
    const { app, plaintext } = createAuthedClientServer()
    const response = await app.request('/v1/unknown', {
      headers: { authorization: `Bearer ${plaintext}` }
    })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toMatchObject({
      error: { code: 'not_found', type: 'invalid_request_error' }
    })
  })

  test('500 errors return sanitized JSON without leaking internal details', async () => {
    const { app, plaintext } = createAuthedClientServer()
    const failingApp = createServer({
      clientAuth: createClientAuth({
        store: {
          findByHash: async () => ({
            id: 'tok-fail',
            name: 'fail',
            restrictModels: false,
            allowedModels: [],
            rpmLimit: null,
            tpmLimit: null,
            expiresAt: null
          }),
          recordUse: async () => undefined
        },
        limiter: createRateLimiter(() => NOW),
        now: () => NOW
      }),
      gateway: {
        store: {
          findRoute: async () => null,
          listEnabledRoutes: async () => {
            throw new Error(`upstream Authorization: Bearer ${sk('secret', 'token', '123')} failed`)
          },
          saveLog: async () => undefined
        }
      }
    })
    const response = await failingApp.request('/v1/models', {
      headers: { authorization: `Bearer ${plaintext}` }
    })
    expect(response.status).toBe(500)
    const body = await response.text()
    expect(body).not.toContain(sk('secret', 'token', '123'))
    expect(app).toBeDefined()
  })
})
