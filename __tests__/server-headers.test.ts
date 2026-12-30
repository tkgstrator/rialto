/** What every response carries, and what probes are told. */
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { serveStatic } from 'hono/bun'
import { createReadiness } from '@/core/readiness'
import { createServer, mountSpaFallback } from '@/server'
import { withEnv } from './core/env-vars'

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"

const expectSecured = ({ headers }: Response): void => {
  expect(headers.get('content-security-policy')).toBe(CSP)
  expect(headers.get('x-content-type-options')).toBe('nosniff')
  expect(headers.get('referrer-policy')).toBe('no-referrer')
  expect(headers.get('x-frame-options')).toBe('DENY')
  // It would outlive the response, for everything else on the host.
  expect(headers.get('strict-transport-security')).toBeNull()
}

test('security headers are on API answers, refusals, static files and the SPA', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rialto-static-'))
  try {
    writeFileSync(path.join(root, 'app.js'), 'export {}')
    const app = createServer({ readiness: async () => undefined })
    app.use('/*', serveStatic({ root }))
    mountSpaFallback(app, '<!doctype html>')
    for (const [url, status] of [
      ['/health', 200],
      ['/ready', 200],
      ['/api/accounts', 401],
      ['/v1/models', 401],
      ['/app.js', 200],
      ['/accounts', 200],
      ['/assets/gone.js', 404]
    ] as const) {
      const response = await app.request(url)
      expect([url, response.status]).toEqual([url, status])
      expectSecured(response)
    }
    expect(await (await app.request('/app.js')).text()).toBe('export {}')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('/ready', () => {
  test('answers 200 while the database does', async () => {
    const response = await createServer({ readiness: async () => [1] }).request('/ready')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ready' })
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  test('answers 503 when it does not, without saying why, while /health stays 200', async () => {
    const app = createServer({ readiness: () => Promise.reject(new Error('postgres://user:pw@db refused')) })
    const response = await app.request('/ready')
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ status: 'not_ready' })
    expect((await app.request('/health')).status).toBe(200)
  })

  test('asks the database by default, and none is configured here', async () => {
    await withEnv({ DATABASE_URL: undefined }, async () => {
      expect((await createServer().request('/ready')).status).toBe(503)
    })
  })

  test('a database that hangs is given up on, and asked only once at a time', async () => {
    const asked: ((value: unknown) => void)[] = []
    const isReady = createReadiness(() => new Promise((resolve) => void asked.push(resolve)), 10)
    expect(await Promise.all([isReady(), isReady()])).toEqual([false, false])
    expect(asked).toHaveLength(1)
    const waiting = isReady()
    expect(asked).toHaveLength(1)
    asked[0](1)
    expect(await waiting).toBe(true)
    await Bun.sleep(0)
    void isReady()
    expect(asked).toHaveLength(2)
  })
})
