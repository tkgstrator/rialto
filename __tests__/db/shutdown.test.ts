/**
 * The real process, stopped by a real signal while it is answering. Only
 * here does it show whether a log entry made it into the database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { encryptSecret, generateAccessToken } from '@/core/crypto'
import { readEnv } from '@/core/env'
import { disconnectPrisma, getPrismaClient } from '@/db/client'
import { assertSafeTestDatabaseUrl } from '../../e2e/db-guard'
import { waitForCondition } from '../harnesses/helpers'

const testDatabaseUrl = readEnv('TEST_DATABASE_URL')
const MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

const chunk = (content: string, finish_reason: string | null = null) => ({
  id: 'c',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'up',
  choices: [{ index: 0, delta: { content }, finish_reason }]
})

/** Says one word, then waits to be told to finish. */
const startUpstream = () => {
  const state = { release: (): void => undefined }
  const released = new Promise<void>((resolve) => {
    state.release = resolve
  })
  const encoder = new TextEncoder()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(
        new ReadableStream({
          start: async (controller) => {
            const send = (data: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`))
            send(chunk('begun'))
            await released
            send(chunk(' and done', 'stop'))
            send({ ...chunk(''), choices: [], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } })
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          }
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      )
  })
  return { server, release: () => state.release() }
}

/** Takes every request and never answers one. */
const startSilentUpstream = () => {
  const state = { asked: 0 }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      state.asked += 1
      return new Promise<Response>(() => undefined)
    }
  })
  return { server, state }
}

const untilHealthy = async (url: string, attempts = 200): Promise<void> => {
  const isUp = await fetch(`${url}/health`).then(
    ({ ok }) => ok,
    () => false
  )
  if (isUp) return
  if (attempts === 0) throw new Error('the server did not start')
  await Bun.sleep(25)
  await untilHealthy(url, attempts - 1)
}

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  const { port } = probe
  probe.stop(true)
  if (port === undefined) throw new Error('no free port')
  return port
}

describe.skipIf(testDatabaseUrl === undefined)('SIGTERM', () => {
  const saved = { DATABASE_URL: process.env.DATABASE_URL, RIALTO_MASTER_KEY: process.env.RIALTO_MASTER_KEY }
  const requireUrl = (): string => {
    if (testDatabaseUrl === undefined) throw new Error('TEST_DATABASE_URL is not set')
    return testDatabaseUrl
  }

  beforeAll(async () => {
    assertSafeTestDatabaseUrl(requireUrl())
    await disconnectPrisma()
    process.env.DATABASE_URL = requireUrl()
    process.env.RIALTO_MASTER_KEY = MASTER_KEY
  })
  afterAll(async () => {
    await disconnectPrisma()
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  beforeEach(async () => {
    await getPrismaClient().$executeRawUnsafe(
      'TRUNCATE TABLE "AccountQuotaSnapshot", "RequestLog", "ModelRouteTarget", "ModelRoute", "AccessToken", "Account" CASCADE'
    )
  })

  /** The real server, with `gpt` and `image` routed to the upstream. */
  const startServer = async (upstreamPort: number | undefined, drainMs: number) => {
    const prisma = getPrismaClient()
    const { plaintext, tokenHash, prefix } = generateAccessToken()
    await prisma.accessToken.create({ data: { name: randomUUID(), tokenHash, prefix } })
    await prisma.account.create({
      data: {
        name: 'up',
        kind: 'api_key',
        vendor: 'openai_compat',
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        secretEnc: encryptSecret('key')
      }
    })
    for (const [modelName, modality] of [
      ['gpt', 'chat'],
      ['image', 'image']
    ] as const) {
      await prisma.modelRoute.create({
        data: { modelName, modality, targets: { create: [{ vendor: 'openai_compat', upstreamModel: 'up' }] } }
      })
    }
    const url = `http://127.0.0.1:${freePort()}`
    const server = Bun.spawn([process.execPath, 'src/index.ts'], {
      cwd: path.resolve(import.meta.dir, '../..'),
      env: { ...process.env, PORT: new URL(url).port, RIALTO_SHUTDOWN_DRAIN_MS: String(drainMs), LOG: 'false' },
      stdout: 'ignore',
      stderr: 'ignore'
    })
    await untilHealthy(url)
    const ask = (endpoint: string, body: object) =>
      fetch(`${url}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${plaintext}` },
        body: JSON.stringify(body)
      })
    return { server, ask }
  }

  const MESSAGES = [{ role: 'user', content: 'Hi' }]

  /** Ends with the server mid-answer. */
  const startAnswering = async (drainMs: number) => {
    const upstream = startUpstream()
    const { server, ask } = await startServer(upstream.server.port, drainMs)
    const response = await ask('/v1/chat/completions', { model: 'gpt', stream: true, messages: MESSAGES })
    expect(response.status).toBe(200)
    const body = response.text().catch(() => 'cut off')
    return { upstream, server, body }
  }

  test('finishes the answer and saves its log entry before exiting', async () => {
    const { upstream, server, body } = await startAnswering(5_000)
    server.kill('SIGTERM')
    await Bun.sleep(200)
    upstream.release()
    expect(await body).toContain('[DONE]')
    expect(await server.exited).toBe(0)
    upstream.server.stop(true)
    const logs = await getPrismaClient().requestLog.findMany()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ status: 200, inputTokens: 7, outputTokens: 5 })
  }, 15_000)

  test('cuts off an answer that takes too long, and saves what it cost', async () => {
    const { upstream, server, body } = await startAnswering(200)
    server.kill('SIGTERM')
    expect(await server.exited).toBe(0)
    await body
    upstream.server.stop(true)
    const logs = await getPrismaClient().requestLog.findMany()
    expect(logs).toHaveLength(1)
    expect(logs[0].status).toBe(499)
    expect(logs[0].inputTokens).toBeGreaterThan(0)
  }, 15_000)

  test.each([
    ['a blocking chat', '/v1/chat/completions', { model: 'gpt', messages: MESSAGES }],
    ['a stream before its first token', '/v1/chat/completions', { model: 'gpt', stream: true, messages: MESSAGES }],
    ['a blocking image', '/v1/images/generations', { model: 'image', prompt: 'A cat' }]
  ])(
    '%s that is still waiting for the upstream is saved too',
    async (_, endpoint, body) => {
      const upstream = startSilentUpstream()
      const { server, ask } = await startServer(upstream.server.port, 200)
      const answer = ask(endpoint, body).catch(() => null)
      await waitForCondition(() => upstream.state.asked === 1, 'the upstream to be asked', 10_000)
      server.kill('SIGTERM')
      expect(await server.exited).toBe(0)
      await answer
      upstream.server.stop(true)
      const logs = await getPrismaClient().requestLog.findMany()
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatchObject({ status: 499, errorCode: null })
      expect(logs[0].inputTokens).toBeGreaterThan(0)
    },
    15_000
  )
})
