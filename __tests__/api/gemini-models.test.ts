/**
 * GET /v1beta/models — Gemini-native ListModels (and GetModel).
 *
 * A Gemini client (`@google/genai`'s `models.list`) reads this before it
 * calls anything, so the surface it was pointed at has to answer it in
 * Google's own shape: `{models: [{name: 'models/<id>', ...}],
 * nextPageToken?}`, `x-goog-api-key` auth, google.rpc.Status errors.
 *
 * What is listed is exactly what the Gemini surface could dispatch for
 * the caller's token — the same visibility rules as `GET /v1/models`
 * (enabled, credentialed, plan / policy, provider priority), plus the
 * Gemini surface's own denied targets and the token's surface scope. A
 * model the token could not call must not appear.
 *
 * Driven through the real auth gate and, where it matters, the real SDK
 * with an in-process fetch, so no server starts and nothing paid is hit.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GoogleGenAI } from '@google/genai'
import { Hono } from 'hono'
import { inboundProxyAuth } from '../../src/api/api-key-auth'
import { v1Route } from '../../src/api/v1/route'
import { geminiModelsRoute } from '../../src/api/v1beta/models-list'
import { getPrismaClient } from '../../src/db/client'
import { resetLlmsContext } from '../../src/llms'
import { INBOUND_MOUNT_PREFIXES } from '../../src/llms/inbound/surfaces'
import { invalidateTokenCache, issueAccessToken } from '../../src/services/access-token-service'
import { applyUiConfig } from '../../src/services/config'
import { invalidateSurfaceCache, updateSurface } from '../../src/services/inbound-surface-service'
import { HAS_DB, resetDbTables, teardownPrisma } from '../db/helpers'

function buildApp(): Hono {
  const app = new Hono()
  // Same mounting index.ts does: one gate per registry-derived prefix.
  for (const prefix of INBOUND_MOUNT_PREFIXES) app.use(prefix, inboundProxyAuth)
  app.route('/', geminiModelsRoute)
  return app
}

const get = (app: Hono, path: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`http://local${path}`, { headers }))

// The SDK, pointed at the in-process app. `fetch` is the only seam it
// offers, which is also how a relay like Frontier MCP wires it.
function sdk(app: Hono, apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    vertexai: false,
    httpOptions: {
      baseUrl: 'http://local',
      apiVersion: 'v1beta',
      fetch: (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init))
    }
  })
}

async function seedProviders(): Promise<void> {
  await applyUiConfig({
    Providers: [
      {
        name: 'google',
        api_base_url: 'https://generativelanguage.googleapis.com/v1beta/models/',
        api_key: 'AIza-test',
        auth_mode: 'api_key',
        models: ['gemini-3-pro', 'gemini-3-flash', 'gemini-3-pro-image']
      },
      {
        name: 'openai',
        api_base_url: 'https://api.openai.com/v1/chat/completions',
        api_key: 'sk-test',
        auth_mode: 'api_key',
        models: ['gpt-5-mini', 'gpt-image-2.6-flare']
      },
      {
        // No key: nothing here can be dispatched, so nothing may be listed.
        name: 'anthropic',
        api_base_url: 'https://api.anthropic.com/v1/messages',
        api_key: '',
        auth_mode: 'api_key',
        models: ['claude-haiku']
      }
    ]
  })
  await getPrismaClient().model.updateMany({ data: { enabled: true } })
  await getPrismaClient().model.updateMany({ where: { name: 'gemini-3-pro' }, data: { contextWindow: 1_048_576 } })
}

const names = (body: { models: Array<{ name: string }> }): string[] => body.models.map((m) => m.name)

describe.skipIf(!HAS_DB)('GET /v1beta/models', () => {
  let token = ''

  beforeEach(async () => {
    await resetDbTables()
    invalidateTokenCache()
    invalidateSurfaceCache()
    await seedProviders()
    token = (await issueAccessToken({ name: 'gemini list' })).plaintext
  })

  afterAll(teardownPrisma)

  describe('auth', () => {
    test('no credential answers 401 in google.rpc.Status shape', async () => {
      const res = await get(buildApp(), '/v1beta/models')
      expect(res.status).toBe(401)
      const body = await res.json()
      expect(body.error).toMatchObject({ code: 401, status: 'UNAUTHENTICATED' })
    })

    test('x-goog-api-key, ?key= and Bearer all open it', async () => {
      const app = buildApp()
      expect((await get(app, '/v1beta/models', { 'x-goog-api-key': token })).status).toBe(200)
      expect((await get(app, `/v1beta/models?key=${token}`)).status).toBe(200)
      expect((await get(app, '/v1beta/models', { authorization: `Bearer ${token}` })).status).toBe(200)
    })

    test('the Anthropic x-api-key convention does not', async () => {
      expect((await get(buildApp(), '/v1beta/models', { 'x-api-key': token })).status).toBe(401)
    })
  })

  describe('the listing', () => {
    test('names every completion model the Gemini surface can dispatch, in Google shape', async () => {
      const res = await get(buildApp(), '/v1beta/models', { 'x-goog-api-key': token })
      expect(res.status).toBe(200)
      const body = await res.json()
      // Sorted by id; image-only and unkeyed models are not callable here.
      expect(names(body)).toEqual([
        'models/gemini-3-flash',
        'models/gemini-3-pro',
        'models/gemini-3-pro-image',
        'models/gpt-5-mini'
      ])
      expect(body.nextPageToken).toBeUndefined()
      const pro = body.models.find((m: { name: string }) => m.name === 'models/gemini-3-pro')
      expect(pro).toMatchObject({
        name: 'models/gemini-3-pro',
        baseModelId: 'gemini-3-pro',
        displayName: 'gemini-3-pro',
        inputTokenLimit: 1_048_576,
        supportedGenerationMethods: ['generateContent']
      })
      // An unknown window is left out rather than invented.
      const flash = body.models.find((m: { name: string }) => m.name === 'models/gemini-3-flash')
      expect(flash.inputTokenLimit).toBeUndefined()
    })

    test('a target turned off on the Gemini surface is not listed', async () => {
      await updateSurface({ surface: 'gemini-generate', deniedTargets: ['openai,gpt-5-mini'] })
      const body = await (await get(buildApp(), '/v1beta/models', { 'x-goog-api-key': token })).json()
      expect(names(body)).not.toContain('models/gpt-5-mini')
      expect(names(body)).toContain('models/gemini-3-pro')
    })

    test('a target turned off on another surface stays listed here', async () => {
      await updateSurface({ surface: 'openai-chat', deniedTargets: ['openai,gpt-5-mini'] })
      const body = await (await get(buildApp(), '/v1beta/models', { 'x-goog-api-key': token })).json()
      expect(names(body)).toContain('models/gpt-5-mini')
    })

    test('a model-restricted token sees only the models it may call', async () => {
      const restricted = await issueAccessToken({
        name: 'gemini pro only',
        policy: {
          restrictModels: true,
          allowedModels: ['google,gemini-3-pro'],
          providerMode: 'system',
          modelProviderRules: []
        }
      })
      const body = await (await get(buildApp(), '/v1beta/models', { 'x-goog-api-key': restricted.plaintext })).json()
      expect(names(body)).toEqual(['models/gemini-3-pro'])
    })

    test('an api-key-only token still sees the api-key Gemini models', async () => {
      const apiKeyOnly = await issueAccessToken({
        name: 'api key lane',
        policy: { restrictModels: false, allowedModels: [], providerMode: 'api_key_only', modelProviderRules: [] }
      })
      const body = await (await get(buildApp(), '/v1beta/models', { 'x-goog-api-key': apiKeyOnly.plaintext })).json()
      expect(names(body)).toContain('models/gemini-3-pro')
    })

    test('a token scoped to the Gemini surface reads it', async () => {
      const scoped = await issueAccessToken({ name: 'gemini only', surfaces: ['gemini-generate'] })
      const res = await get(buildApp(), '/v1beta/models', { 'x-goog-api-key': scoped.plaintext })
      expect(res.status).toBe(200)
      expect(names(await res.json())).toContain('models/gemini-3-pro')
    })

    test('a token scoped away from the Gemini surface reads an empty list, not the full menu', async () => {
      // The catalog read is exempt from the scope gate (reading the menu
      // spends nothing), so the scope is honoured by filtering instead:
      // nothing is callable on this surface with that token.
      const scoped = await issueAccessToken({ name: 'chat only', surfaces: ['openai-chat'] })
      const res = await get(buildApp(), '/v1beta/models', { 'x-goog-api-key': scoped.plaintext })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ models: [] })
    })
  })

  describe('pagination', () => {
    test('pageSize splits the list and nextPageToken walks it to the end', async () => {
      const app = buildApp()
      const first = await (await get(app, '/v1beta/models?pageSize=3', { 'x-goog-api-key': token })).json()
      expect(names(first)).toEqual(['models/gemini-3-flash', 'models/gemini-3-pro', 'models/gemini-3-pro-image'])
      expect(typeof first.nextPageToken).toBe('string')
      const second = await (
        await get(app, `/v1beta/models?pageSize=3&pageToken=${encodeURIComponent(first.nextPageToken)}`, {
          'x-goog-api-key': token
        })
      ).json()
      expect(names(second)).toEqual(['models/gpt-5-mini'])
      expect(second.nextPageToken).toBeUndefined()
    })

    test('a malformed pageToken is INVALID_ARGUMENT', async () => {
      const res = await get(buildApp(), '/v1beta/models?pageToken=%%%', { 'x-goog-api-key': token })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toMatchObject({ code: 400, status: 'INVALID_ARGUMENT' })
    })

    test('a negative or non-numeric pageSize is INVALID_ARGUMENT', async () => {
      const app = buildApp()
      for (const size of ['-1', 'abc', '1.5']) {
        const res = await get(app, `/v1beta/models?pageSize=${size}`, { 'x-goog-api-key': token })
        expect(res.status).toBe(400)
        expect((await res.json()).error.status).toBe('INVALID_ARGUMENT')
      }
    })
  })

  describe('GetModel', () => {
    test('GET /v1beta/models/<id> answers the same entry the listing carries', async () => {
      const res = await get(buildApp(), '/v1beta/models/gemini-3-pro', { 'x-goog-api-key': token })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({
        name: 'models/gemini-3-pro',
        supportedGenerationMethods: ['generateContent']
      })
    })

    test('a model the token may not call is NOT_FOUND, exactly like one that does not exist', async () => {
      const restricted = await issueAccessToken({
        name: 'gemini pro only',
        policy: {
          restrictModels: true,
          allowedModels: ['google,gemini-3-pro'],
          providerMode: 'system',
          modelProviderRules: []
        }
      })
      const app = buildApp()
      for (const id of ['gpt-5-mini', 'does-not-exist']) {
        const res = await get(app, `/v1beta/models/${id}`, { 'x-goog-api-key': restricted.plaintext })
        expect(res.status).toBe(404)
        expect((await res.json()).error).toMatchObject({ code: 404, status: 'NOT_FOUND' })
      }
    })
  })

  describe('@google/genai', () => {
    test('models.list pages through every model with the SDK fields a client filters on', async () => {
      const pager = await sdk(buildApp(), token).models.list({ config: { pageSize: 2 } })
      const seen: Array<{ name?: string; supportedActions?: string[] }> = []
      for await (const model of pager) seen.push(model)
      expect(seen.map((m) => m.name)).toEqual([
        'models/gemini-3-flash',
        'models/gemini-3-pro',
        'models/gemini-3-pro-image',
        'models/gpt-5-mini'
      ])
      // The SDK maps supportedGenerationMethods onto supportedActions;
      // a relay filters on it before offering a model for generation.
      for (const model of seen) expect(model.supportedActions).toContain('generateContent')
    })

    test('models.get resolves the bare id the SDK prefixes with models/', async () => {
      const model = await sdk(buildApp(), token).models.get({ model: 'gemini-3-pro' })
      expect(model.name).toBe('models/gemini-3-pro')
      expect(model.inputTokenLimit).toBe(1_048_576)
    })

    test('a wrong key surfaces as the SDK’s own 401 error, not a parse failure', async () => {
      await expect(sdk(buildApp(), 'wrong').models.list()).rejects.toThrow(/401|UNAUTHENTICATED/)
    })
  })
})

/**
 * Native generation on the API-key lane, end to end and unpaid.
 *
 * Not about the listing itself, but it is why the listing exists: a
 * relay lists, then calls `models.generateContent`, and for an image
 * model asks for `responseModalities: ['TEXT', 'IMAGE']`. A Gemini client
 * on a `google` api_key provider takes the pipeline's bypass path, so the
 * request and the response (inline image bytes included) must cross
 * Rialto unchanged apart from the URL and the credential. Google is a
 * stubbed `fetch` here.
 */
describe.skipIf(!HAS_DB)('POST /v1beta/models/:model:generateContent on an api-key-only token', () => {
  const originalFetch = globalThis.fetch
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64')

  beforeEach(async () => {
    await resetDbTables()
    invalidateTokenCache()
    invalidateSurfaceCache()
    resetLlmsContext()
    await seedProviders()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetLlmsContext()
  })

  afterAll(teardownPrisma)

  test('text and inline-image output reach the SDK; the client token never reaches Google', async () => {
    const issued = await issueAccessToken({
      name: 'frontier relay',
      surfaces: ['gemini-generate'],
      policy: { restrictModels: false, allowedModels: [], providerMode: 'api_key_only', modelProviderRules: [] }
    })
    const sent: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
    const upstream = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      sent.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body))
      })
      return Response.json({
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ text: 'Here is the image.' }, { inlineData: { mimeType: 'image/png', data: PNG } }]
            }
          }
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7, totalTokenCount: 12 },
        modelVersion: 'gemini-3-pro-image'
      })
    }
    globalThis.fetch = Object.assign(upstream, { preconnect: originalFetch.preconnect })

    const app = buildApp()
    app.route('/', v1Route)
    // The SDK's own fetch goes to the in-process app; the stub above only
    // sees what Rialto sends upstream.
    const client = sdk(app, issued.plaintext)
    const response = await client.models.generateContent({
      model: 'gemini-3-pro-image',
      contents: [{ role: 'user', parts: [{ text: 'draw a cat' }] }],
      config: { responseModalities: ['TEXT', 'IMAGE'] }
    })

    const parts = response.candidates?.[0]?.content?.parts
    expect(parts?.[0]?.text).toBe('Here is the image.')
    expect(parts?.[1]?.inlineData).toEqual({ mimeType: 'image/png', data: PNG })

    expect(sent).toHaveLength(1)
    expect(sent[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image:generateContent'
    )
    // The provider key replaced the Rialto token on the way out.
    expect(sent[0].headers.get('x-goog-api-key')).toBe('AIza-test')
    expect(JSON.stringify([...sent[0].headers])).not.toContain(issued.plaintext)
    // Body passed through: modalities intact, route-injected fields gone.
    expect(sent[0].body.generationConfig).toEqual({ responseModalities: ['TEXT', 'IMAGE'] })
    expect(sent[0].body.model).toBeUndefined()
    expect(sent[0].body.stream).toBeUndefined()
  })
})
