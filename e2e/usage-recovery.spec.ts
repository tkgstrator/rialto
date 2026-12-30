import dayjs from 'dayjs'
import { expect, test } from 'playwright/test'
import {
  closeDbPool,
  resetDatabase,
  seedAccessToken,
  seedAccount,
  seedRequestLogs,
  signInAsAdmin,
  trackUnexpectedErrors
} from './helpers'

test.afterAll(async () => {
  await closeDbPool()
})

test.describe('usage filtering, pagination and fault recovery', () => {
  test.use({ serviceWorkers: 'block' })

  test.beforeEach(async () => {
    await resetDatabase()
  })

  test('renders overview, Token & Cost columns, filters by model/token, and paginates Next/Previous', async ({
    page
  }) => {
    const accountA = await seedAccount({ name: 'Account Alpha' })
    const accountB = await seedAccount({ name: 'Account Beta' })
    const tokenA = await seedAccessToken('Alpha Bot')
    const tokenB = await seedAccessToken('Beta Bot')

    const now = dayjs()
    const logs = Array.from({ length: 30 }, (_, index) => {
      const isAlpha = index % 2 === 0
      return {
        accessTokenId: isAlpha ? tokenA.id : tokenB.id,
        accountId: isAlpha ? accountA.id : accountB.id,
        requestedModel: isAlpha ? 'model-alpha' : 'model-beta',
        upstreamModel: isAlpha ? 'upstream-alpha' : 'upstream-beta',
        inputTokens: 200,
        outputTokens: 100,
        costUsd: 0.0125,
        durationMs: 320,
        createdAt: now.subtract(index + 1, 'minute').toDate()
      }
    })
    await seedRequestLogs(logs)

    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page)

    const logsSection = page.locator('section[aria-label="Recent requests"]').filter({ visible: true })
    await expect(logsSection).toBeVisible()
    await expect(logsSection.getByRole('columnheader', { name: 'Token' })).toBeVisible()
    await expect(logsSection.getByRole('columnheader', { name: 'Cost' })).toBeVisible()

    // Page 1 shows 25 rows; Next goes to Page 2 (5 rows); Previous returns to Page 1.
    await expect(logsSection.locator('tbody tr')).toHaveCount(25)
    await expect(page.getByText('Page 1')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Previous' })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Next' })).toBeEnabled()

    await page.getByRole('button', { name: 'Next' }).click()
    await expect(page.getByText('Page 2')).toBeVisible()
    await expect(logsSection.locator('tbody tr')).toHaveCount(5)
    await expect(page.getByRole('button', { name: 'Next' })).toBeDisabled()

    await page.getByRole('button', { name: 'Previous' }).click()
    await expect(page.getByText('Page 1')).toBeVisible()
    await expect(logsSection.locator('tbody tr')).toHaveCount(25)

    // Filter by model-alpha -> 15 matching rows, all showing model-alpha.
    await page.getByRole('combobox', { name: 'Filter by model' }).click()
    await page.getByRole('option', { name: 'model-alpha' }).click()
    await expect(logsSection.locator('tbody tr')).toHaveCount(15)
    await expect(logsSection.getByText('model-beta')).toHaveCount(0)

    // Clear filters, then filter by Beta Bot token -> 15 matching rows, all showing Beta Bot.
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await expect(logsSection.locator('tbody tr')).toHaveCount(25)

    await page.getByRole('combobox', { name: 'Filter by token' }).click()
    await page.getByRole('option', { name: /Beta Bot/ }).click()
    await expect(logsSection.locator('tbody tr')).toHaveCount(15)
    await expect(logsSection.getByText('Alpha Bot')).toHaveCount(0)
    await expect(logsSection.getByText('$0.0125').first()).toBeVisible()
    tracker.assertClean()
  })

  test('shows reload error toast with Retry on overview 500 and recovers when retried', async ({ page }) => {
    const account = await seedAccount({ name: 'Recovery Account' })
    const token = await seedAccessToken('Recovery Token')
    await seedRequestLogs([
      {
        accessTokenId: token.id,
        accountId: account.id,
        requestedModel: 'model-recovery',
        upstreamModel: 'upstream-recovery',
        costUsd: 0.005,
        createdAt: dayjs().subtract(2, 'minute').toDate()
      }
    ])

    const tracker = trackUnexpectedErrors(page, {
      allowInitialAuthProbe: true,
      expectedFailures: [{ method: 'GET', pathname: '/api/usage/overview', status: 500, minHits: 1, maxHits: 1 }]
    })
    await signInAsAdmin(page)

    const logsSection = page.locator('section[aria-label="Recent requests"]').filter({ visible: true })
    await expect(logsSection.getByText('model-recovery')).toBeVisible()

    const shouldFail = { overview: true }
    await page.route('**/api/usage/overview*', (route) => {
      if (shouldFail.overview) {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Injected overview outage' } })
        })
      }
      return route.continue()
    })

    await page.getByRole('button', { name: 'Refresh' }).click()
    const errorToast = page.locator('[data-sonner-toast]').filter({ hasText: 'Injected overview outage' })
    await expect(errorToast).toBeVisible()
    const retryButton = errorToast.getByRole('button', { name: 'Retry' })
    await expect(retryButton).toBeVisible()

    shouldFail.overview = false
    const recoveryResponse = page.waitForResponse(
      (response) => response.url().includes('/api/usage/overview') && response.status() === 200
    )
    await retryButton.click()
    await recoveryResponse
    await expect(errorToast).toBeHidden()
    await expect(logsSection.getByText('model-recovery')).toBeVisible()
    tracker.assertClean()
  })

  test('renders Unavailable rather than Deleted token when /api/tokens fails with 500', async ({ page }) => {
    const account = await seedAccount({ name: 'Token Fail Account' })
    const token = await seedAccessToken('Unseen Token')
    await seedRequestLogs([
      {
        accessTokenId: token.id,
        accountId: account.id,
        requestedModel: 'model-token-fail',
        upstreamModel: 'upstream-token-fail',
        createdAt: dayjs().subtract(1, 'minute').toDate()
      }
    ])

    const tracker = trackUnexpectedErrors(page, {
      allowInitialAuthProbe: true,
      expectedFailures: [{ method: 'GET', pathname: '/api/tokens', status: 500, minHits: 1, maxHits: 1 }]
    })

    await page.route('**/api/tokens', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Tokens store down' } })
      })
    )

    await signInAsAdmin(page)

    const logsSection = page.locator('section[aria-label="Recent requests"]').filter({ visible: true })
    await expect(logsSection.getByText('model-token-fail')).toBeVisible()
    await expect(logsSection.getByText('Unavailable')).toBeVisible()
    await expect(logsSection.getByText('Deleted token')).toHaveCount(0)
    tracker.assertClean()
  })
})

test.describe('PWA offline service worker', () => {
  test.use({ serviceWorkers: 'allow' })

  test.beforeEach(async () => {
    await resetDatabase()
  })

  test('serves PWA assets, caches SPA shell offline without caching /api, and recovers online', async ({
    context,
    page,
    request
  }) => {
    const missingAsset = await request.get('/assets/nonexistent-e2e.js')
    expect(missingAsset.status()).toBe(404)
    expect(missingAsset.headers()['content-type']).not.toContain('text/html')

    const manifestRes = await request.get('/manifest.json')
    expect(manifestRes.status()).toBe(200)
    const manifest: unknown = await manifestRes.json()
    expect(manifest).toMatchObject({ name: 'Rialto', display: 'standalone' })

    const swRes = await request.get('/sw.js')
    expect(swRes.status()).toBe(200)
    expect(swRes.headers()['content-type']).toContain('javascript')

    const account = await seedAccount({ name: 'Offline Guard Account' })
    const token = await seedAccessToken('Offline Guard Token')
    await seedRequestLogs([
      {
        accessTokenId: token.id,
        accountId: account.id,
        requestedModel: 'model-offline-protected',
        upstreamModel: 'upstream-offline-protected',
        createdAt: dayjs().subtract(1, 'minute').toDate()
      }
    ])

    const tracker = trackUnexpectedErrors(page, {
      allowInitialAuthProbe: true,
      expectedRequestFailures: [{ method: 'GET', pathname: '/api/accounts', minHits: 2, maxHits: 2 }]
    })

    await signInAsAdmin(page)
    const logsSection = page.locator('section[aria-label="Recent requests"]').filter({ visible: true })
    await expect(logsSection.getByText('model-offline-protected')).toBeVisible()

    // Wait for app-initiated service worker registration, reload once, and confirm active control.
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready
    })
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible()
    const hasController = await page.evaluate(() => navigator.serviceWorker.controller !== null)
    expect(hasController).toBe(true)

    try {
      await context.setOffline(true)
      await page.reload()

      // Cached SPA shell renders an offline error screen, never stale protected Usage data.
      await expect(page.getByRole('heading', { level: 1, name: 'Unable to connect' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toHaveCount(0)
      await expect(page.getByText('model-offline-protected')).toHaveCount(0)

      // Protected /api responses are never served from service worker cache while offline.
      const offlineApi = await page.evaluate(async () => {
        try {
          const response = await fetch('/api/accounts')
          return { ok: response.ok, status: response.status, rejected: false }
        } catch {
          return { ok: false, status: 0, rejected: true }
        }
      })
      expect(offlineApi.ok).toBe(false)
      expect(offlineApi.rejected || offlineApi.status !== 200).toBe(true)
    } finally {
      await context.setOffline(false)
    }

    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible()
    await expect(logsSection.getByText('model-offline-protected')).toBeVisible()
    tracker.assertClean()
  })
})
