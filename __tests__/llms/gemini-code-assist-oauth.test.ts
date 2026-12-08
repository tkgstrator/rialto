/**
 * The Gemini Code Assist subscription transformer.
 *
 * Unlike every other subscription vendor this one is not a passthrough:
 * the backend takes a Gemini `generateContent` body WRAPPED in
 * `{ model, project, request }`, and the project has to be the account's
 * own Cloud project. The wrapping is the whole contract, so the claims
 * worth pinning are the request shape, the URL, and that a missing
 * project is refused with something an operator can act on instead of a
 * 400 from Google.
 */

import { afterAll, describe, expect, mock, test } from 'bun:test'
import type { RuntimeProvider, TransformerContext, UnifiedChatRequest } from '../../src/schemas/domain'

// The project comes from the DB. Stubbed at the module boundary so the
// transformer runs without Prisma; anything not seeded has none.
const projects = new Map<string, string>()

const real = await import('../../src/services/subscription-account-sync-service')

mock.module('../../src/services/subscription-account-sync-service', () => {
  const stub = {
    ...real,
    getSubAccountProject: async (id: string): Promise<string | null> => projects.get(id) ?? null
  }
  return stub
})

const { GeminiCodeAssistOauthTransformer } = await import('../../src/llms/transformers/gemini/code-assist-oauth')

afterAll(() => {
  mock.restore()
})

const provider = {
  name: 'gemini-cli',
  api_base_url: 'https://cloudcode-pa.googleapis.com/v1internal',
  api_key: 'oauth',
  models: ['gemini-3-pro'],
  transformer: {
    subscriptionAuth: { subAccountId: 'sa_project', accessToken: 'at_test', refreshToken: 'rt_test' }
  }
} as unknown as RuntimeProvider

// No `accountSessionKey`, so the auth falls to the provider's own
// `subscriptionAuth` block (the model-test probe path) instead of the
// account picker, which would need a DB.
// The account is named by the provider's own `subscriptionAuth` block (the
// model-test probe path); with no session key the picker is skipped, so the
// context only has to carry a request id.
const context = (): TransformerContext => ({ req: { reqId: 'req-1' } }) as unknown as TransformerContext

const request = (over: Partial<UnifiedChatRequest> = {}): UnifiedChatRequest =>
  ({
    model: 'gemini-3-pro',
    stream: false,
    messages: [{ role: 'user', content: 'hi' }],
    ...over
  }) as unknown as UnifiedChatRequest

const seed = (id: string, project: string): void => {
  projects.set(id, project)
}

const transformer = new GeminiCodeAssistOauthTransformer()

describe('GeminiCodeAssistOauthTransformer', () => {
  test('wraps the body with the model, the account project and the Gemini request', async () => {
    seed('sa_project', 'gcp-project-1')

    const result = await transformer.transformRequestIn(request(), provider, context())

    const body = result.body as { model: string; project: string; request: Record<string, unknown> }
    expect(body.model).toBe('gemini-3-pro')
    expect(body.project).toBe('gcp-project-1')
    // The inner body is the plain Gemini shape: no `model` / `stream`
    // keys, which the backend rejects as unknown fields.
    expect(body.request.model).toBeUndefined()
    expect(body.request.stream).toBeUndefined()
    expect(Array.isArray(body.request.contents)).toBe(true)

    const config = result.config as { url: string; outboundModel: string; headers: Record<string, string> }
    expect(config.url).toBe('https://cloudcode-pa.googleapis.com/v1internal:generateContent')
    expect(config.outboundModel).toBe('gemini-3-pro')
    expect(config.headers.authorization).toBe('Bearer at_test')
    expect(config.headers.accept).toBe('application/json')
  })

  test('a stream asks for SSE', async () => {
    seed('sa_stream', 'gcp-project-2')

    const result = await transformer.transformRequestIn(request({ stream: true }), provider, context())

    const config = result.config as { url: string; headers: Record<string, string> }
    expect(config.url).toBe('https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse')
    expect(config.headers.accept).toBe('text/event-stream')
  })

  test('an account with no project falls back to the provider`s own', async () => {
    const withProject = {
      ...provider,
      project_id: 'operator-project',
      transformer: { subscriptionAuth: { subAccountId: 'sa_unseeded', accessToken: 'at_test' } }
    } as unknown as RuntimeProvider

    const result = await transformer.transformRequestIn(request(), withProject, context())
    expect((result.body as { project: string }).project).toBe('operator-project')
  })

  test('no project anywhere is a 502 that says what to do', async () => {
    const noProject = {
      ...provider,
      transformer: { subscriptionAuth: { subAccountId: 'sa_unseeded', accessToken: 'at_test' } }
    } as unknown as RuntimeProvider
    const failure = await transformer.transformRequestIn(request(), noProject, context()).catch((err: unknown) => err)

    expect((failure as { status: number }).status).toBe(502)
    expect((failure as Error).message).toContain('project')
  })
})
