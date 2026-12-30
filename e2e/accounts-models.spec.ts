import { expect, test } from 'playwright/test'
import { closeDbPool, resetDatabase, signInAsAdmin, trackUnexpectedErrors } from './helpers'

test.describe('accounts and model routes CRUD', () => {
  test.beforeEach(async () => {
    await resetDatabase()
  })

  test.afterAll(async () => {
    await closeDbPool()
  })

  test('creates, edits, toggles, cancels delete, and deletes account and model route with reload persistence', async ({
    page
  }) => {
    const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
    await signInAsAdmin(page)

    await page.getByRole('link', { name: 'Accounts' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Accounts & models' })).toBeVisible()
    await expect(page.getByText('No accounts yet')).toBeVisible()

    // Empty state CTA opens Add account dialog.
    const emptyAccountCta = page.locator('main').getByText('No accounts yet').locator('..').getByRole('button', {
      name: 'Add account'
    })
    await expect(emptyAccountCta).toBeVisible()
    await emptyAccountCta.click()

    const addAccountDialog = page.getByRole('dialog', { name: 'Add account' })
    await expect(addAccountDialog).toBeVisible()
    await addAccountDialog.getByLabel('Name').fill('Local Mock LLM')
    await addAccountDialog.getByLabel('Vendor').click()
    await page.getByRole('option', { name: 'OpenAI-compatible' }).click()
    await addAccountDialog.getByLabel('API key').fill(['sk', 'e2e', 'compat', 'key'].join('-'))
    await addAccountDialog.getByLabel('Base URL').fill('http://127.0.0.1:19999/v1')
    await addAccountDialog.getByRole('button', { name: 'Add account' }).click()
    await expect(addAccountDialog).toBeHidden()

    const visibleAccounts = page.locator('section[aria-label="Accounts"]').filter({ visible: true })
    await expect(visibleAccounts.getByText('Local Mock LLM')).toBeVisible()

    // Reload verifies create persistence.
    await page.reload()
    await expect(visibleAccounts.getByText('Local Mock LLM')).toBeVisible()

    // Edit account name and priority, then verify persistence across reload.
    await visibleAccounts.getByRole('button', { name: 'Edit Local Mock LLM' }).click()
    const editAccountDialog = page.getByRole('dialog', { name: 'Edit account' })
    await expect(editAccountDialog).toBeVisible()
    await editAccountDialog.getByLabel('Name').fill('Local Mock LLM Edited')
    await editAccountDialog.getByLabel('Priority (lower is tried first)').fill('42')
    await editAccountDialog.getByRole('button', { name: 'Save changes' }).click()
    await expect(editAccountDialog).toBeHidden()
    await expect(visibleAccounts.getByText('Local Mock LLM Edited')).toBeVisible()
    await expect(visibleAccounts.getByText('42')).toBeVisible()

    await page.reload()
    await expect(visibleAccounts.getByText('Local Mock LLM Edited')).toBeVisible()
    await expect(visibleAccounts.getByText('42')).toBeVisible()

    // Toggle account enabled switch and confirm persistence across reload.
    const enabledSwitch = visibleAccounts.getByRole('switch', { name: 'Local Mock LLM Edited enabled' })
    await expect(enabledSwitch).toHaveAttribute('aria-checked', 'true')
    await enabledSwitch.click()
    await expect(enabledSwitch).toHaveAttribute('aria-checked', 'false')

    await page.reload()
    await expect(visibleAccounts.getByRole('switch', { name: 'Local Mock LLM Edited enabled' })).toHaveAttribute(
      'aria-checked',
      'false'
    )

    // Switch to Models tab and create a model route targeting the account.
    await page.getByRole('tab', { name: 'Models' }).click()
    await expect(page.getByText('No model routes yet')).toBeVisible()

    const emptyModelCta = page.locator('main').getByText('No model routes yet').locator('..').getByRole('button', {
      name: 'Add model route'
    })
    await expect(emptyModelCta).toBeVisible()
    await emptyModelCta.click()

    const addModelDialog = page.getByRole('dialog', { name: 'Add model' })
    await expect(addModelDialog).toBeVisible()
    await addModelDialog.getByLabel('Model name clients send').fill('e2e-gpt')

    const targetFieldset = addModelDialog.locator('fieldset').first()
    await targetFieldset.getByLabel('Vendor').click()
    await page.getByRole('option', { name: 'OpenAI-compatible' }).click()
    await targetFieldset.getByLabel('Account').click()
    await page.getByRole('option', { name: 'Local Mock LLM Edited' }).click()
    await targetFieldset.getByLabel('Upstream model').fill('mock-gpt-v1')

    await addModelDialog.getByRole('button', { name: 'Add model' }).click()
    await expect(addModelDialog).toBeHidden()

    const visibleModels = page.locator('section[aria-label="Models"]').filter({ visible: true })
    await expect(visibleModels.getByText('e2e-gpt')).toBeVisible()
    await expect(visibleModels.getByText(/Local Mock LLM Edited/)).toBeVisible()

    // Reload keeps the Models tab active and preserves the created route.
    await page.reload()
    await expect(visibleModels.getByText('e2e-gpt')).toBeVisible()

    // Edit model route name and upstream model, then verify persistence across reload.
    await visibleModels.getByRole('button', { name: 'Edit e2e-gpt' }).click()
    const editModelDialog = page.getByRole('dialog', { name: 'Edit model' })
    await expect(editModelDialog).toBeVisible()
    await editModelDialog.getByLabel('Model name clients send').fill('e2e-gpt-v2')
    await editModelDialog.locator('fieldset').first().getByLabel('Upstream model').fill('mock-gpt-v2')
    await editModelDialog.getByRole('button', { name: 'Save changes' }).click()
    await expect(editModelDialog).toBeHidden()
    await expect(visibleModels.getByText('e2e-gpt-v2')).toBeVisible()
    await expect(visibleModels.getByText(/mock-gpt-v2/)).toBeVisible()

    await page.reload()
    await expect(visibleModels.getByText('e2e-gpt-v2')).toBeVisible()
    await expect(visibleModels.getByText(/mock-gpt-v2/)).toBeVisible()

    // Cancel-on-Delete keeps the model route intact; confirming deletes it.
    await visibleModels.getByRole('button', { name: 'Delete e2e-gpt-v2' }).click()
    const deleteModelAlert = page.getByRole('alertdialog', { name: 'Delete e2e-gpt-v2?' })
    await expect(deleteModelAlert).toBeVisible()
    await deleteModelAlert.getByRole('button', { name: 'Cancel' }).click()
    await expect(deleteModelAlert).toBeHidden()
    await expect(visibleModels.getByText('e2e-gpt-v2')).toBeVisible()

    await visibleModels.getByRole('button', { name: 'Delete e2e-gpt-v2' }).click()
    await expect(deleteModelAlert).toBeVisible()
    await deleteModelAlert.getByRole('button', { name: 'Delete model' }).click()
    await expect(deleteModelAlert).toBeHidden()
    await expect(page.getByText('No model routes yet')).toBeVisible()

    await page.reload()
    await expect(page.getByText('No model routes yet')).toBeVisible()

    // Switch back to Accounts tab: Cancel-on-Delete keeps account, then confirm delete.
    await page.getByRole('tab', { name: 'Accounts' }).click()
    await expect(visibleAccounts.getByText('Local Mock LLM Edited')).toBeVisible()
    await visibleAccounts.getByRole('button', { name: 'Delete Local Mock LLM Edited' }).click()
    const deleteAccountAlert = page.getByRole('alertdialog', { name: 'Delete Local Mock LLM Edited?' })
    await expect(deleteAccountAlert).toBeVisible()
    await deleteAccountAlert.getByRole('button', { name: 'Cancel' }).click()
    await expect(deleteAccountAlert).toBeHidden()
    await expect(visibleAccounts.getByText('Local Mock LLM Edited')).toBeVisible()

    await visibleAccounts.getByRole('button', { name: 'Delete Local Mock LLM Edited' }).click()
    await expect(deleteAccountAlert).toBeVisible()
    await deleteAccountAlert.getByRole('button', { name: 'Delete account' }).click()
    await expect(deleteAccountAlert).toBeHidden()
    await expect(page.getByText('No accounts yet')).toBeVisible()

    await page.reload()
    await expect(page.getByText('No accounts yet')).toBeVisible()
    tracker.assertClean()
  })
})
