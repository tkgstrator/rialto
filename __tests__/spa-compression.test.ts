/** The SPA's files are compressed; what the API streams is not held back. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { serveStatic } from 'hono/bun'
import { createClientAuth } from '@/core/auth'
import { generateAccessToken } from '@/core/crypto'
import { createServer, mountSpa } from '@/server'
import { account, route, TOKEN } from './gateway/helpers'
import { CHAT, FINISH, text } from './gateway/scripted'

const SCRIPT = `export const words = '${'compressible '.repeat(500)}'`
const INDEX = `<!doctype html><title>${'Rialto '.repeat(500)}</title>`
const GZIP = { 'accept-encoding': 'gzip' }

const dir = { root: '' }
beforeAll(() => {
  dir.root = mkdtempSync(path.join(tmpdir(), 'rialto-spa-'))
  mkdirSync(path.join(dir.root, 'assets'))
  writeFileSync(path.join(dir.root, 'assets/app.js'), SCRIPT)
  writeFileSync(path.join(dir.root, 'icon.png'), SCRIPT)
})
afterAll(() => {
  rmSync(dir.root, { recursive: true, force: true })
})

const withSpa = (options: Parameters<typeof createServer>[0] = {}) => {
  const app = createServer({ readiness: async () => undefined, ...options })
  mountSpa(app, serveStatic({ root: dir.root }), INDEX)
  return app
}

const unzipped = async (response: Response): Promise<string> =>
  new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await response.arrayBuffer())))

describe('the SPA', () => {
  test.each([
    ['/assets/app.js', SCRIPT],
    ['/accounts', INDEX]
  ])('%s is compressed for those who accept it', async (url, content) => {
    const response = await withSpa().request(url, { headers: GZIP })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-encoding')).toBe('gzip')
    expect(response.headers.get('vary')).toContain('Accept-Encoding')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await unzipped(response)).toBe(content)

    const plain = await withSpa().request(url)
    expect(plain.headers.get('content-encoding')).toBeNull()
    expect(await plain.text()).toBe(content)
  })

  test('images are left as they are', async () => {
    const response = await withSpa().request('/icon.png', { headers: GZIP })
    expect(response.headers.get('content-encoding')).toBeNull()
  })

  test('a missing asset is still a 404', async () => {
    expect((await withSpa().request('/assets/gone.js', { headers: GZIP })).status).toBe(404)
  })
})

describe('the API', () => {
  const { plaintext } = generateAccessToken()

  test('a streamed answer arrives as it is made, uncompressed', async () => {
    const gate: { open: () => void } = { open: () => undefined }
    const opened = new Promise<void>((resolve) => {
      gate.open = resolve
    })
    const app = withSpa({
      clientAuth: createClientAuth({
        store: { findByHash: async () => TOKEN, recordUse: async () => undefined }
      }),
      gateway: {
        chatExecutor: async () =>
          (async function* () {
            yield text('first')
            await opened
            yield text('second')
            yield FINISH
          })(),
        store: {
          findRoute: async () => route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }]),
          listEnabledRoutes: async () => [],
          saveLog: async () => undefined
        },
        pool: {
          selectAccountsForVendor: async () => [account('a', 'openai')],
          markAccountCooldown: async () => undefined,
          markAccountInvalid: async () => undefined,
          clearAccountCooldown: async () => undefined,
          evictAccount: () => undefined
        }
      }
    })
    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { ...GZIP, 'content-type': 'application/json', authorization: `Bearer ${plaintext}` },
      body: JSON.stringify({ ...CHAT, stream: true })
    })
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('content-encoding')).toBeNull()
    if (response.body === null) throw new Error('no body')
    const decoder = new TextDecoder()
    const received: string[] = []
    // `second` is not made before `first` has been read.
    for await (const chunk of response.body) {
      received.push(decoder.decode(chunk, { stream: true }))
      if (received.join('').includes('first')) gate.open()
    }
    expect(received.join('')).toContain('second')
  })

  test.each(['/health', '/api/accounts', '/v1/models', '/v1beta/models', '/v1/nothing'])(
    '%s is not compressed',
    async (url) => {
      const response = await withSpa().request(url, { headers: GZIP })
      expect(response.headers.get('content-encoding')).toBeNull()
      expect(response.headers.get('vary')).toBeNull()
    }
  )
})
