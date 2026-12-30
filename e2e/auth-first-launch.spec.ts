import { expect, test } from 'playwright/test'
import { closeDbPool, E2E_ADMIN_TOKEN, resetDatabase, signInAsAdmin, trackUnexpectedErrors } from './helpers'

test.describe('first-launch authentication gate', () => {
  test.use({ serviceWorkers: 'block' })

  test.beforeEach(async () => {
    await resetDatabase()
  })

  test.afterAll(async () => {
    await closeDbPool()
  })

  test('unauthenticated load shows AdminSignIn without flashing dashboard or calling /api/usage', async ({ page }) => {
    const tracker = trackUnexpectedErrors(page, {
      expectedFailures: [{ method: 'GET', pathname: '/api/accounts', status: 401, minHits: 1, maxHits: 1 }]
    })
    const apiRequests: string[] = []
    const sawUsageHeading = { value: false }

    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/api/')) apiRequests.push(path)
    })

    await page.addInitScript(() => {
      const observer = new MutationObserver(() => {
        const heading = document.querySelector('h1')
        if (heading !== null && heading.textContent?.trim() === 'Usage') {
          Reflect.set(window, '__sawUsageHeading', true)
        }
      })
      observer.observe(document, { childList: true, subtree: true })
    })

    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Rialto' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toHaveCount(0)

    sawUsageHeading.value = await page.evaluate(() => Reflect.get(window, '__sawUsageHeading') === true)
    expect(sawUsageHeading.value).toBe(false)
    expect(apiRequests.filter((path) => path.startsWith('/api/usage'))).toEqual([])
    expect(apiRequests).toContain('/api/accounts')
    tracker.assertClean()
  })

  test('wrong admin token shows inline invalid state and stays on sign-in', async ({ page }) => {
    const tracker = trackUnexpectedErrors(page, {
      expectedFailures: [{ method: 'GET', pathname: '/api/accounts', status: 401, minHits: 2, maxHits: 2 }]
    })

    await page.goto('/')
    const input = page.getByLabel('Enter RIALTO_ADMIN_TOKEN')
    await expect(input).toBeVisible()

    await input.fill('definitely-wrong-admin-token')
    const submit = page.getByRole('button', { name: 'Sign in' })
    const before = await submit.boundingBox()
    await submit.click()

    await expect(input).toHaveAttribute('aria-invalid', 'true')
    await expect(page.getByRole('alert')).toHaveText('Invalid admin token.')
    await expect(input).toHaveAccessibleDescription('Invalid admin token.')
    expect(await submit.boundingBox(), 'The error moved the Sign in button').toEqual(before)
    await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Rialto' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toHaveCount(0)
    tracker.assertClean()
  })

  test('valid admin token persists across reload and sign-out clears the session', async ({ page }) => {
    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page, E2E_ADMIN_TOKEN)

    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible()

    const storedBeforeSignOut = await page.evaluate(() => sessionStorage.getItem('rialto_admin_token'))
    expect(storedBeforeSignOut).toBe(E2E_ADMIN_TOKEN)

    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Rialto' })).toBeVisible()

    const storedAfterSignOut = await page.evaluate(() => sessionStorage.getItem('rialto_admin_token'))
    expect(storedAfterSignOut).toBeNull()

    tracker.assertClean()
  })

  test('mid-session 401 on /api/tokens transitions cleanly back to AdminSignIn', async ({ page }) => {
    const tracker = trackUnexpectedErrors(page, {
      allowInitialAuthProbe: true,
      expectedFailures: [{ method: 'GET', pathname: '/api/tokens', status: 401, minHits: 1, maxHits: 1 }]
    })
    await signInAsAdmin(page, E2E_ADMIN_TOKEN)

    await page.route('**/api/tokens', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Session expired' } })
      })
    )

    await page.getByRole('link', { name: 'Tokens' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Rialto' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Tokens' })).toHaveCount(0)
    tracker.assertClean()
  })
})
