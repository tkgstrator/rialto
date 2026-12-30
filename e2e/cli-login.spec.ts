import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from 'playwright/test'
import { closeDbPool, getE2eDataDir, resetDatabase, seedAccount, signInAsAdmin, trackUnexpectedErrors } from './helpers'

const writeFileAtomic = (targetPath: string, content: string): void => {
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, content)
  renameSync(tmpPath, targetPath)
}

test.describe('CLI headless login browser flow with fake codex binary', () => {
  test.beforeEach(async () => {
    await resetDatabase()
  })

  test.afterAll(async () => {
    await closeDbPool()
  })

  test('displays fake device code, supports cancel, recovers from failure, and persists sign-in across reload', async ({
    page
  }) => {
    const account = await seedAccount({
      name: 'Fake Codex CLI',
      kind: 'cli_harness',
      vendor: 'codex_cli',
      baseUrl: null,
      authStatus: 'unknown'
    })

    const codexHome = path.join(getE2eDataDir(), 'accounts', 'codex_cli', account.id)
    const releaseFile = path.join(codexHome, 'e2e-release')
    const signedInFile = path.join(codexHome, 'e2e-signed-in')
    mkdirSync(codexHome, { recursive: true })
    rmSync(releaseFile, { force: true })
    rmSync(signedInFile, { force: true })

    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page)

    await page.getByRole('link', { name: 'Accounts', exact: true }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Accounts & models' })).toBeVisible()

    // Proves fake codex binary won PATH precedence over node_modules/.bin/codex.
    const harnessesBar = page.locator('section[aria-label="Installed CLI harnesses"]')
    await expect(harnessesBar.getByText('Codex CLI: 0.999.0-e2e-fake')).toBeVisible()

    const visibleAccounts = page.locator('section[aria-label="Accounts"]').filter({ visible: true })
    await expect(visibleAccounts.getByText('Fake Codex CLI')).toBeVisible()
    await expect(visibleAccounts.getByText('Needs sign-in')).toBeVisible()

    await visibleAccounts.getByRole('button', { name: 'Sign in Fake Codex CLI' }).click()
    const dialog = page.getByRole('dialog', { name: 'Sign in · Fake Codex CLI (Codex CLI)' })
    await expect(dialog).toBeVisible()

    // 1. Start headless sign-in -> verify fake URL & fake device code, then cancel cleanly.
    await dialog.getByRole('button', { name: 'Start sign-in' }).click()
    const openLink = dialog.getByRole('link', { name: 'Open sign-in page' })
    await expect(openLink).toHaveAttribute('href', 'https://fake.e2e.invalid/codex/device')
    await expect(dialog.getByText('FAKE-E2ECODE')).toBeVisible()
    await expect(dialog.getByText('Waiting for browser confirmation…')).toBeVisible()

    await dialog.getByRole('button', { name: 'Cancel sign-in' }).click()
    await expect(dialog.getByRole('button', { name: 'Start sign-in' })).toBeVisible()
    await expect(dialog.getByText('FAKE-E2ECODE')).toHaveCount(0)

    // 2. Start sign-in again in fail mode -> polling surfaces failure alert and enables retry.
    rmSync(releaseFile, { force: true })
    await dialog.getByRole('button', { name: 'Start sign-in' }).click()
    await expect(dialog.getByText('FAKE-E2ECODE')).toBeVisible()

    writeFileAtomic(releaseFile, 'fail')
    await expect(dialog.getByRole('alert')).toContainText('Fake device authorization denied')
    await expect(dialog.getByRole('button', { name: 'Start sign-in' })).toBeVisible()

    // 3. Retry in success mode -> polling detects success, closes dialog, and reload persists state.
    await dialog.getByRole('button', { name: 'Start sign-in' }).click()
    await expect(dialog.getByText('FAKE-E2ECODE')).toBeVisible()
    await expect(dialog.getByRole('alert')).toHaveCount(0)

    writeFileAtomic(releaseFile, 'succeed')
    await expect(dialog).toBeHidden()
    await expect(visibleAccounts.getByText('Ready')).toBeVisible()
    await expect(visibleAccounts.getByText('Needs sign-in')).toHaveCount(0)

    await page.reload()
    await expect(visibleAccounts.getByText('Fake Codex CLI')).toBeVisible()
    await expect(visibleAccounts.getByText('Ready')).toBeVisible()
    await expect(visibleAccounts.getByText('Needs sign-in')).toHaveCount(0)

    tracker.assertClean()
  })
})
