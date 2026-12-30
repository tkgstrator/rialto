import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { serveStatic } from 'hono/bun'
import { mountSpaFallback } from '@/server'

describe('PWA service worker & static asset 404 safety', () => {
  test('public/sw.js refuses to cache text/html responses on static asset paths', async () => {
    const swSource = readFileSync('public/sw.js', 'utf8')
    expect(swSource).toContain("response.headers.get('content-type')")
    expect(swSource).toContain('text/html')

    const listeners = new Map<string, (event: unknown) => void>()
    const cachedEntries = new Map<string, Response>()
    const mockCache = {
      add: async () => undefined,
      put: async (req: Request, res: Response) => {
        cachedEntries.set(req.url, res)
      }
    }
    const mockCaches = {
      open: async () => mockCache,
      keys: async () => [],
      delete: async () => true,
      match: async (req: Request) => cachedEntries.get(req.url)
    }
    const mockFetchResponses = new Map<string, Response>([
      [
        'https://rialto.example/assets/stale-chunk.js',
        new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' }
        })
      ],
      [
        'https://rialto.example/assets/valid-chunk.js',
        new Response('export const ok = true;', {
          status: 200,
          headers: { 'content-type': 'application/javascript; charset=utf-8' }
        })
      ]
    ])

    const mockSelf = {
      location: { origin: 'https://rialto.example' },
      addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
      skipWaiting: () => undefined,
      clients: { claim: async () => undefined }
    }

    const evaluate = new Function('self', 'caches', 'fetch', swSource)
    evaluate(mockSelf, mockCaches, async (req: Request) => {
      const response = mockFetchResponses.get(req.url)
      if (response === undefined) return new Response('Not Found', { status: 404 })
      return response.clone()
    })

    const onFetch = listeners.get('fetch')
    expect(onFetch).toBeDefined()

    const dispatchFetch = async (url: string): Promise<Response> => {
      const captured: Array<Promise<Response>> = []
      onFetch?.({
        request: new Request(url, { method: 'GET' }),
        respondWith: (promise: Promise<Response>) => captured.push(promise)
      })
      expect(captured.length).toBe(1)
      return captured[0]
    }

    // HTML returned for a .js URL must NOT be cached.
    const htmlRes = await dispatchFetch('https://rialto.example/assets/stale-chunk.js')
    expect(htmlRes.status).toBe(200)
    await Bun.sleep(10)
    expect(cachedEntries.has('https://rialto.example/assets/stale-chunk.js')).toBe(false)

    // Genuine JS returned for a .js URL IS cached.
    const jsRes = await dispatchFetch('https://rialto.example/assets/valid-chunk.js')
    expect(jsRes.status).toBe(200)
    await Bun.sleep(10)
    expect(cachedEntries.has('https://rialto.example/assets/valid-chunk.js')).toBe(true)
  })

  test('missing /assets/* files return 404 instead of falling back to index.html', async () => {
    const distDir = mkdtempSync(join(tmpdir(), 'rialto-dist-'))
    try {
      mkdirSync(join(distDir, 'assets'), { recursive: true })
      writeFileSync(join(distDir, 'assets', 'real-chunk.js'), 'console.log("ok")')
      const indexHtml = '<!doctype html><html><body>SPA Shell</body></html>'
      writeFileSync(join(distDir, 'index.html'), indexHtml)

      const app = new Hono()
      app.use('/*', serveStatic({ root: distDir }))
      mountSpaFallback(app, indexHtml)

      const existingAsset = await app.request('/assets/real-chunk.js')
      expect(existingAsset.status).toBe(200)
      expect(await existingAsset.text()).toContain('console.log("ok")')

      const missingAsset = await app.request('/assets/nonexistent-abc.js')
      expect(missingAsset.status).toBe(404)
      expect(missingAsset.headers.get('content-type')).not.toContain('text/html')
      expect(await missingAsset.text()).not.toContain('SPA Shell')

      const spaRoute = await app.request('/tokens')
      expect(spaRoute.status).toBe(200)
      expect(spaRoute.headers.get('content-type')).toContain('text/html')
      expect(await spaRoute.text()).toContain('SPA Shell')
    } finally {
      rmSync(distDir, { recursive: true, force: true })
    }
  })
})
