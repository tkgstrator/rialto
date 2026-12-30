import dayjs from 'dayjs'
import { type APIResponse, expect, test } from 'playwright/test'
import {
  closeDbPool,
  E2E_ADMIN_TOKEN,
  resetDatabase,
  seedAccessToken,
  seedAccount,
  seedModelRoute,
  seedRequestLogs,
  signInAsAdmin,
  trackUnexpectedErrors
} from './helpers'

const ADMIN_HEADERS = { authorization: `Bearer ${E2E_ADMIN_TOKEN}` }

const CSP_REPORTER = '__reportCspViolation'

const expectSecurityHeaders = (response: APIResponse, label: string): void => {
  const headers = response.headers()
  expect(headers, label).toMatchObject({
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  })
  const directives = headers['content-security-policy']?.split('; ')
  expect(directives, `${label}: content-security-policy`).toEqual(
    expect.arrayContaining(["default-src 'self'", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'"])
  )
}

const expectNoStore = (response: APIResponse, label: string): void => {
  expect(response.headers()['cache-control'], `${label}: cache-control`).toBe('no-store')
}

test.describe('security headers and fail-closed gates', () => {
  test.use({ serviceWorkers: 'block' })

  test.beforeEach(async () => {
    await resetDatabase()
  })

  test.afterAll(async () => {
    await closeDbPool()
  })

  test('every surface sends the security headers, and /api and /ready are never stored', async ({ request }) => {
    for (const path of ['/', '/accounts']) {
      const shell = await request.get(path)
      expect(shell.status(), path).toBe(200)
      expect(shell.headers()['content-type'], path).toContain('text/html')
      expectSecurityHeaders(shell, path)
    }

    const health = await request.get('/health')
    expect(health.status()).toBe(200)
    expectSecurityHeaders(health, '/health')

    const ready = await request.get('/ready')
    expect(ready.status()).toBe(200)
    expectSecurityHeaders(ready, '/ready')
    expectNoStore(ready, '/ready')

    // No token at all, rather than a wrong one: only wrong ones count towards the sign-in lockout.
    const anonymous = await request.get('/api/accounts')
    expect(anonymous.status()).toBe(401)
    expectSecurityHeaders(anonymous, 'anonymous /api/accounts')
    expectNoStore(anonymous, 'anonymous /api/accounts')

    const authenticated = [
      { path: '/api/accounts', status: 200 },
      { path: '/api/models', status: 200 },
      { path: '/api/tokens', status: 200 },
      { path: '/api/usage/overview', status: 200 },
      { path: '/api/usage/logs', status: 200 },
      { path: '/api/no-such-endpoint', status: 404 }
    ]
    for (const { path, status } of authenticated) {
      const response = await request.get(path, { headers: ADMIN_HEADERS })
      expect(response.status(), path).toBe(status)
      expectSecurityHeaders(response, path)
      expectNoStore(response, path)
    }
  })

  test('agy_cli accounts are refused by default and leave nothing behind', async ({ request }) => {
    const refused = await request.post('/api/accounts', {
      headers: ADMIN_HEADERS,
      data: { name: 'Gated Agy', kind: 'cli_harness', vendor: 'agy_cli' }
    })
    expect(refused.status()).toBe(403)
    expect(await refused.text()).toContain('RIALTO_ENABLE_AGY_CLI')
    expectSecurityHeaders(refused, 'agy_cli refusal')
    expectNoStore(refused, 'agy_cli refusal')

    const accounts = await request.get('/api/accounts', { headers: ADMIN_HEADERS })
    expect(await accounts.json()).toEqual({ accounts: [] })
  })

  test('writes without expectedVersion are refused with 400 and change nothing', async ({ request }) => {
    const account = await seedAccount({ name: 'Versioned Account' })
    const model = await seedModelRoute({ modelName: 'versioned-model', upstreamModel: 'mock-gpt' })
    const token = await seedAccessToken('Versioned Token')

    const writes = [
      { method: 'PATCH', path: `/api/accounts/${account.id}`, data: { name: 'Overwritten' } },
      { method: 'PATCH', path: `/api/models/${model.id}`, data: { modelName: 'overwritten' } },
      { method: 'PATCH', path: `/api/tokens/${token.id}`, data: { name: 'Overwritten' } },
      { method: 'POST', path: `/api/tokens/${token.id}/rotate`, data: {} }
    ]
    for (const { method, path, data } of writes) {
      const response = await request.fetch(path, { method, headers: ADMIN_HEADERS, data })
      const label = `${method} ${path}`
      expect(response.status(), label).toBe(400)
      expect(await response.text(), label).toContain('expectedVersion')
      expectNoStore(response, label)
    }

    const listed = async (path: string): Promise<unknown> =>
      (await request.get(path, { headers: ADMIN_HEADERS })).json()
    expect(await listed('/api/accounts')).toMatchObject({ accounts: [{ name: 'Versioned Account', version: 0 }] })
    expect(await listed('/api/models')).toMatchObject({ models: [{ modelName: 'versioned-model', version: 0 }] })
    expect(await listed('/api/tokens')).toMatchObject({ tokens: [{ name: 'Versioned Token', version: 0 }] })
    const stillValid = await request.get('/v1/models', { headers: { authorization: `Bearer ${token.plaintext}` } })
    expect(stillValid.status()).toBe(200)

    // The same writes go through once they name the version, so nothing else was wrong with them.
    for (const [index, { method, path, data }] of writes.entries()) {
      const expectedVersion = index === writes.length - 1 ? 1 : 0
      const response = await request.fetch(path, {
        method,
        headers: ADMIN_HEADERS,
        data: { ...data, expectedVersion }
      })
      expect(response.status(), `${method} ${path} with a version`).toBe(200)
    }
  })

  test('all four pages load without a page error or unexpected CSP violation, and the policy is enforced', async ({
    page
  }) => {
    const account = await seedAccount({ name: 'Policy Account' })
    const token = await seedAccessToken('Policy Token')
    // Rows make the charts render, which is where inline styles come from.
    await seedRequestLogs([
      {
        accessTokenId: token.id,
        accountId: account.id,
        requestedModel: 'policy-model',
        upstreamModel: 'policy-upstream',
        createdAt: dayjs().subtract(2, 'minute').toDate()
      }
    ])

    const violations: string[] = []
    await page.exposeFunction(CSP_REPORTER, (violation: string) => {
      violations.push(violation)
    })
    await page.addInitScript((reporter) => {
      document.addEventListener('securitypolicyviolation', (event) => {
        Reflect.get(window, reporter)(`${event.effectiveDirective} ${event.blockedURI}`)
      })
    }, CSP_REPORTER)
    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page)

    const pages = [
      { path: '/', lands: '/', heading: 'Usage', section: 'Recent requests', text: 'policy-model' },
      // Not a route of its own: the SPA sends it to the usage page.
      { path: '/usage', lands: '/', heading: 'Usage', section: 'Recent requests', text: 'policy-model' },
      { path: '/accounts', lands: '/accounts', heading: 'Accounts & models', section: 'Accounts', text: account.name },
      { path: '/tokens', lands: '/tokens', heading: 'Tokens', section: 'Access tokens', text: token.name }
    ]
    for (const { path, lands, heading, section, text } of pages) {
      await page.goto(path)
      await expect(page).toHaveURL(lands)
      await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
      const content = page.locator(`section[aria-label="${section}"]`).filter({ visible: true })
      await expect(content.getByText(text).first()).toBeVisible()
    }
    expect(violations).toEqual([])
    tracker.assertClean()

    // Proves that the listener above would have heard one, and that the browser applies the policy.
    await page.evaluate(() => {
      const script = document.createElement('script')
      script.textContent = 'window.__inlineScriptRan = true'
      document.head.append(script)
    })
    await expect.poll(() => violations).toEqual(['script-src-elem inline'])
    expect(await page.evaluate(() => Reflect.has(window, '__inlineScriptRan'))).toBe(false)
  })
})
