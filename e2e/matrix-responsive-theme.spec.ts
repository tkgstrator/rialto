import dayjs from 'dayjs'
import { expect, type Locator, type Page, test } from 'playwright/test'
import {
  closeDbPool,
  resetDatabase,
  seedAccessToken,
  seedAccount,
  seedModelRoute,
  seedRequestLogs,
  signInAsAdmin,
  trackUnexpectedErrors
} from './helpers'

const assertNoHorizontalOverflow = async (page: Page, label: string): Promise<void> => {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }))
  expect(metrics.scrollWidth, `Horizontal overflow on ${label}`).toBeLessThanOrEqual(metrics.innerWidth)
}

const assertFullyInViewportHorizontally = async (page: Page, locator: Locator, label: string): Promise<void> => {
  await expect(locator, `${label} should be visible`).toBeVisible()
  const box = await locator.boundingBox()
  expect(box, `${label} should have a bounding box`).not.toBeNull()
  const viewportWidth = await page.evaluate(() => window.innerWidth)
  if (box !== null) {
    expect(box.x, `${label} left edge clipped`).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, `${label} right edge overflows viewport`).toBeLessThanOrEqual(viewportWidth + 1)
  }
}

// overflow-x-auto hides what does not fit, so the page itself never overflows when a table is clipped.
const assertTableNotClipped = async (section: Locator, label: string): Promise<void> => {
  const hidden = await section.evaluate((element) => element.scrollWidth - element.clientWidth)
  expect(hidden, `${label} scrolls sideways`).toBeLessThanOrEqual(0)
}

test.describe('responsive matrix, theme toggle and keyboard dialog dismissal', () => {
  test.beforeEach(async () => {
    await resetDatabase()
    const account = await seedAccount({ name: 'Matrix Account' })
    await seedModelRoute({
      modelName: 'matrix-model',
      accountId: account.id,
      upstreamModel: 'matrix-upstream'
    })
    const token = await seedAccessToken('Matrix Token')
    await seedRequestLogs([
      {
        accessTokenId: token.id,
        accountId: account.id,
        requestedModel: 'matrix-model',
        upstreamModel: 'matrix-upstream',
        costUsd: 0.004,
        createdAt: dayjs().subtract(5, 'minute').toDate()
      }
    ])
  })

  test.afterAll(async () => {
    await closeDbPool()
  })

  const viewports = [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'mobile', width: 390, height: 844 }
  ] as const

  for (const viewport of viewports) {
    test(`zero horizontal overflow and visible row actions on ${viewport.name} (${viewport.width}x${viewport.height})`, async ({
      page
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
      await signInAsAdmin(page)

      // Usage page
      await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible()
      await expect(page.locator('section[aria-label="Recent requests"]').filter({ visible: true })).toBeVisible()
      await assertNoHorizontalOverflow(page, `Usage (${viewport.name})`)

      // Tokens page
      await page.getByRole('link', { name: 'Tokens' }).click()
      await expect(page.getByRole('heading', { level: 1, name: 'Tokens' })).toBeVisible()
      const tokensSection = page.locator('section[aria-label="Access tokens"]').filter({ visible: true })
      await expect(tokensSection.getByText('Matrix Token')).toBeVisible()
      await assertNoHorizontalOverflow(page, `Tokens (${viewport.name})`)
      await assertFullyInViewportHorizontally(
        page,
        tokensSection.getByRole('button', { name: 'Rotate Matrix Token' }),
        `Rotate button (${viewport.name})`
      )
      await assertFullyInViewportHorizontally(
        page,
        tokensSection.getByRole('button', { name: 'Edit Matrix Token' }),
        `Edit button (${viewport.name})`
      )
      await assertFullyInViewportHorizontally(
        page,
        tokensSection.getByRole('button', { name: 'Delete Matrix Token' }),
        `Delete button (${viewport.name})`
      )

      // Accounts page
      await page.getByRole('link', { name: 'Accounts' }).click()
      await expect(page.getByRole('heading', { level: 1, name: 'Accounts & models' })).toBeVisible()
      const accountsSection = page.locator('section[aria-label="Accounts"]').filter({ visible: true })
      await expect(accountsSection.getByText('Matrix Account')).toBeVisible()
      await assertNoHorizontalOverflow(page, `Accounts (${viewport.name})`)
      await assertFullyInViewportHorizontally(
        page,
        accountsSection.getByRole('button', { name: 'Edit Matrix Account' }),
        `Account Edit button (${viewport.name})`
      )
      await assertFullyInViewportHorizontally(
        page,
        accountsSection.getByRole('button', { name: 'Delete Matrix Account' }),
        `Account Delete button (${viewport.name})`
      )

      // Models tab
      await page.getByRole('tab', { name: 'Models' }).click()
      const modelsSection = page.locator('section[aria-label="Models"]').filter({ visible: true })
      await expect(modelsSection.getByText('matrix-model')).toBeVisible()
      await assertNoHorizontalOverflow(page, `Models (${viewport.name})`)
      await assertFullyInViewportHorizontally(
        page,
        modelsSection.getByRole('button', { name: 'Edit matrix-model' }),
        `Model Edit button (${viewport.name})`
      )
      await assertFullyInViewportHorizontally(
        page,
        modelsSection.getByRole('button', { name: 'Delete matrix-model' }),
        `Model Delete button (${viewport.name})`
      )

      tracker.assertClean()
    })
  }

  test('shows every Accounts and Recent requests column at 1280x800 with long names', async ({ page }) => {
    const accountName = 'production-primary-claude-east-us-cluster-01'
    const account = await seedAccount({
      name: accountName,
      kind: 'cli_harness',
      vendor: 'claude_cli',
      baseUrl: null,
      priority: 10_000
    })
    await seedAccount({ name: 'production-primary-openai-east-us-cluster-01', authStatus: 'invalid' })
    const token = await seedAccessToken('production-ci-automation-token-long-name')
    const longLog = {
      accessTokenId: token.id,
      accountId: account.id,
      requestedModel: 'claude-sonnet-long-model-name-20261231-preview',
      upstreamModel: 'upstream-provider/claude-sonnet-long-20261231',
      inputTokens: 1_234_567,
      outputTokens: 128_400,
      cacheReadTokens: 2_345_678,
      costUsd: 12.3456,
      durationMs: 124_500
    }
    await seedRequestLogs([
      { ...longLog, status: 502, errorCode: 'upstream_unavailable', isTerminal: false },
      { ...longLog, errorCode: 'upstream_unavailable' }
    ])

    await page.setViewportSize({ width: 1280, height: 800 })
    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page)

    const logs = page.locator('section[aria-label="Recent requests"]').filter({ visible: true })
    await expect(logs.locator('tbody tr')).toHaveCount(3)
    await expect(logs.getByText('Retry', { exact: true })).toHaveCount(1)
    await assertTableNotClipped(logs, 'Recent requests')
    for (const name of ['Cost', 'Duration']) {
      await assertFullyInViewportHorizontally(page, logs.getByRole('columnheader', { name }), `${name} column`)
    }
    await assertFullyInViewportHorizontally(page, logs.getByRole('cell', { name: '$12.35' }).first(), 'Cost cell')

    await page.getByRole('link', { name: 'Accounts', exact: true }).first().click()
    await expect(page.getByRole('heading', { level: 1, name: 'Accounts & models' })).toBeVisible()
    const accounts = page.locator('section[aria-label="Accounts"]').filter({ visible: true })
    await expect(accounts.getByTitle(accountName, { exact: true })).toBeVisible()
    await assertTableNotClipped(accounts, 'Accounts')
    for (const action of ['Sign in', 'Probe', 'Edit', 'Delete']) {
      await assertFullyInViewportHorizontally(
        page,
        accounts.getByRole('button', { name: `${action} ${accountName}` }),
        `${action} button`
      )
    }
    tracker.assertClean()
  })

  test('toggles dark theme, persists across reload, and toggles back to light', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page)

    const isDark = () => page.evaluate(() => document.documentElement.classList.contains('dark'))
    expect(await isDark()).toBe(false)

    await page.getByRole('button', { name: 'Switch to dark theme' }).click()
    await expect.poll(isDark).toBe(true)

    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible()
    expect(await isDark()).toBe(true)

    await page.getByRole('button', { name: 'Switch to light theme' }).click()
    await expect.poll(isDark).toBe(false)

    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible()
    expect(await isDark()).toBe(false)

    tracker.assertClean()
  })

  test('closes Create token dialog and ConfirmDialog cleanly with Escape key', async ({ page }) => {
    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page)

    await page.getByRole('link', { name: 'Tokens' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Tokens' })).toBeVisible()

    await page.getByRole('button', { name: 'Create token' }).click()
    const dialog = page.getByRole('dialog', { name: 'Create token' })
    await expect(dialog).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    const tokensSection = page.locator('section[aria-label="Access tokens"]').filter({ visible: true })
    await tokensSection.getByRole('button', { name: 'Delete Matrix Token' }).click()
    const confirmDialog = page.getByRole('alertdialog', { name: 'Delete Matrix Token?' })
    await expect(confirmDialog).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(confirmDialog).toBeHidden()
    await expect(tokensSection.getByText('Matrix Token')).toBeVisible()

    tracker.assertClean()
  })
})
