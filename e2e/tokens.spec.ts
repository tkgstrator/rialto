import { expect, test } from 'playwright/test'
import { closeDbPool, resetDatabase, signInAsAdmin, trackUnexpectedErrors } from './helpers'

test.describe('tokens CRUD, rotation and live /v1 verification', () => {
  test.beforeEach(async () => {
    await resetDatabase()
  })

  test.afterAll(async () => {
    await closeDbPool()
  })

  test('creates, verifies, rotates, and deletes a token with full persistence', async ({ page, request }) => {
    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page)

    await page.getByRole('link', { name: 'Tokens' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Tokens' })).toBeVisible()
    await expect(page.getByText('No tokens yet')).toBeVisible()

    // Empty state primary CTA opens the create dialog.
    const emptyStateCta = page.locator('main').getByText('No tokens yet').locator('..').getByRole('button', {
      name: 'Create token'
    })
    await expect(emptyStateCta).toBeVisible()
    await emptyStateCta.click()

    const createDialog = page.getByRole('dialog', { name: 'Create token' })
    await expect(createDialog).toBeVisible()
    await createDialog.getByLabel('Name').fill('CI Deploy Bot')
    await createDialog.getByRole('button', { name: 'Create token' }).click()

    // SecretDialog opens with token secret, copyable /v1 base URL, and curl snippet.
    const secretDialog = page.getByRole('dialog', { name: 'Token for CI Deploy Bot' })
    await expect(secretDialog).toBeVisible()
    const initialSecret = await secretDialog.getByLabel('Access token').inputValue()
    expect(initialSecret).toMatch(/^rialto_/)

    const apiBaseUrl = await secretDialog.getByLabel('API base URL').inputValue()
    expect(apiBaseUrl).toMatch(/\/v1$/)

    const curlText = await secretDialog.locator('pre code').textContent()
    expect(curlText).toContain(`${apiBaseUrl}/models`)
    expect(curlText).toContain(`Authorization: Bearer ${initialSecret}`)

    await secretDialog.getByRole('button', { name: 'Done' }).click()
    await expect(secretDialog).toBeHidden()

    // Token persists in the table across page reload.
    const visibleTable = page.locator('section[aria-label="Access tokens"]').filter({ visible: true })
    await expect(visibleTable.getByText('CI Deploy Bot')).toBeVisible()
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Tokens' })).toBeVisible()
    await expect(visibleTable.getByText('CI Deploy Bot')).toBeVisible()

    // ConfirmDialog Cancel keeps the existing token working.
    await visibleTable.getByRole('button', { name: 'Rotate CI Deploy Bot' }).click()
    const rotateAlert = page.getByRole('alertdialog', { name: 'Rotate CI Deploy Bot?' })
    await expect(rotateAlert).toBeVisible()
    await rotateAlert.getByRole('button', { name: 'Cancel' }).click()
    await expect(rotateAlert).toBeHidden()

    const stillValid = await request.get('/v1/models', {
      headers: { authorization: `Bearer ${initialSecret}` }
    })
    expect(stillValid.status()).toBe(200)

    // ConfirmDialog Confirm rotates the secret: old -> 401, new -> 200.
    await visibleTable.getByRole('button', { name: 'Rotate CI Deploy Bot' }).click()
    await expect(rotateAlert).toBeVisible()
    await rotateAlert.getByRole('button', { name: 'Rotate token' }).click()

    await expect(secretDialog).toBeVisible()
    const rotatedSecret = await secretDialog.getByLabel('Access token').inputValue()
    expect(rotatedSecret).toMatch(/^rialto_/)
    expect(rotatedSecret).not.toBe(initialSecret)
    await secretDialog.getByRole('button', { name: 'Done' }).click()
    await expect(secretDialog).toBeHidden()

    const oldCheck = await request.get('/v1/models', {
      headers: { authorization: `Bearer ${initialSecret}` }
    })
    expect(oldCheck.status()).toBe(401)

    const newCheck = await request.get('/v1/models', {
      headers: { authorization: `Bearer ${rotatedSecret}` }
    })
    expect(newCheck.status()).toBe(200)

    // Delete token removes row and persists across reload.
    await visibleTable.getByRole('button', { name: 'Delete CI Deploy Bot' }).click()
    const deleteAlert = page.getByRole('alertdialog', { name: 'Delete CI Deploy Bot?' })
    await expect(deleteAlert).toBeVisible()
    await deleteAlert.getByRole('button', { name: 'Delete token' }).click()
    await expect(deleteAlert).toBeHidden()

    await expect(page.getByText('No tokens yet')).toBeVisible()
    await page.reload()
    await expect(page.getByText('No tokens yet')).toBeVisible()
    tracker.assertClean()
  })
})
