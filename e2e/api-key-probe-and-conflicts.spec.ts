import { createServer, type Server } from 'node:http'
import { type APIRequestContext, expect, type Locator, type Page, test } from 'playwright/test'
import { z } from 'zod'
import {
  closeDbPool,
  E2E_ADMIN_TOKEN,
  resetDatabase,
  seedAccessToken,
  seedAccount,
  seedModelRoute,
  signInAsAdmin,
  trackUnexpectedErrors
} from './helpers'

type Resource = 'accounts' | 'models' | 'tokens'

const ADMIN_HEADERS = { authorization: `Bearer ${E2E_ADMIN_TOKEN}` }

const RowSchema = z.looseObject({ id: z.string().nonempty(), version: z.number().int().min(0) })
const RowListSchema = z.record(z.string().nonempty(), z.array(RowSchema))

const fetchRow = async (request: APIRequestContext, resource: Resource, id: string) => {
  const response = await request.get(`/api/${resource}`, { headers: ADMIN_HEADERS })
  expect(response.status()).toBe(200)
  const parsed = RowListSchema.safeParse(await response.json())
  const row = parsed.success ? parsed.data[resource]?.find((candidate) => candidate.id === id) : undefined
  if (row === undefined) throw new Error(`/api/${resource} did not list ${id}`)
  return row
}

/** Another operator's edit: the open page is not told, so the version it holds goes stale. */
const editElsewhere = async (
  request: APIRequestContext,
  resource: Resource,
  id: string,
  change: Record<string, unknown>
): Promise<void> => {
  const { version } = await fetchRow(request, resource, id)
  const response = await request.patch(`/api/${resource}/${id}`, {
    headers: ADMIN_HEADERS,
    data: { ...change, expectedVersion: version }
  })
  expect(response.status()).toBe(200)
  expect(await fetchRow(request, resource, id)).toMatchObject({ ...change, version: version + 1 })
}

const visibleSection = (page: Page, label: string): Locator =>
  page.locator(`section[aria-label="${label}"]`).filter({ visible: true })

const rowOf = (section: Locator, name: string): Locator => section.getByRole('row').filter({ hasText: name })

const toastWith = (page: Page, text: string): Locator => page.locator('[data-sonner-toast]').filter({ hasText: text })

// ---------------------------------------------------------- mock upstream

interface MockUpstream {
  server: Server
  baseUrl: string
  answer: { accepts: boolean }
  calls: { url: string | undefined; authorization: string | undefined }[]
}

const startMockUpstream = async (): Promise<MockUpstream> => {
  const answer = { accepts: false }
  const calls: MockUpstream['calls'] = []
  const server = createServer((incoming, outgoing) => {
    const { authorization } = incoming.headers
    calls.push({ url: incoming.url, authorization })
    const isModelList = incoming.method === 'GET' && incoming.url === '/v1/models'
    const status = isModelList ? (answer.accepts ? 200 : 401) : 404
    // Quotes the key back, as OpenAI does, so that the redaction is exercised too.
    const refusal = { error: { message: `Incorrect API key provided: ${authorization?.replace('Bearer ', '')}` } }
    outgoing.writeHead(status, { 'content-type': 'application/json' })
    outgoing.end(JSON.stringify(status === 200 ? { data: [{ id: 'gpt-4o-mini' }] } : refusal))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('The mock upstream has no TCP port')
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1`, answer, calls }
}

const stopMockUpstream = async ({ server }: MockUpstream): Promise<void> => {
  const closed = new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
  // The gateway keeps its connection alive, which close() alone would wait for.
  server.closeAllConnections()
  await closed
}

// --------------------------------------------------------- dialog conflict

interface ConflictCase {
  resource: Resource
  id: string
  dialog: Locator
  nameLabel: string
  nameKey: 'name' | 'modelName'
  savedName: string
  draftName: string
  /** What the other operator changes: a field of its own, so that a lost update would show. */
  elsewhere: { key: string; label: string; value: number }
}

const walkThroughConflict = async (request: APIRequestContext, scenario: ConflictCase): Promise<void> => {
  const { resource, id, dialog, nameLabel, nameKey, savedName, draftName, elsewhere } = scenario
  await expect(dialog).toBeVisible()
  const nameInput = dialog.getByLabel(nameLabel, { exact: true })
  await expect(nameInput).toHaveValue(savedName)
  await nameInput.fill(draftName)

  await editElsewhere(request, resource, id, { [elsewhere.key]: elsewhere.value })
  await dialog.getByRole('button', { name: 'Save changes' }).click()

  // Refused, and neither side's work is gone: the draft is on screen, the other edit in the database.
  const conflictAlert = dialog.getByRole('alert').filter({ hasText: 'Not saved: conflict' })
  await expect(conflictAlert).toBeVisible()
  await expect(conflictAlert).toContainText('was modified concurrently; reload and retry.')
  await expect(conflictAlert).toContainText('Your edits are still here.')
  await expect(nameInput).toHaveValue(draftName)
  expect(await fetchRow(request, resource, id)).toMatchObject({
    [nameKey]: savedName,
    [elsewhere.key]: elsewhere.value,
    version: 1
  })

  await conflictAlert.getByRole('button', { name: 'Reload latest' }).click()
  await expect(conflictAlert).toBeHidden()
  await expect(nameInput).toHaveValue(savedName)
  await expect(dialog.getByLabel(elsewhere.label, { exact: true })).toHaveValue(String(elsewhere.value))

  await nameInput.fill(draftName)
  await dialog.getByRole('button', { name: 'Save changes' }).click()
  await expect(dialog).toBeHidden()
  expect(await fetchRow(request, resource, id)).toMatchObject({
    [nameKey]: draftName,
    [elsewhere.key]: elsewhere.value,
    version: 2
  })
}

const conflictOn = (resource: Resource, id: string) => ({
  method: 'PATCH',
  pathname: `/api/${resource}/${id}`,
  status: 409,
  minHits: 1,
  maxHits: 1
})

test.describe('API key probe and optimistic locking', () => {
  // A service worker would answer requests before page.route sees them.
  test.use({ serviceWorkers: 'block' })

  test.beforeEach(async () => {
    await resetDatabase()
  })

  test.afterAll(async () => {
    await closeDbPool()
  })

  test('API key account goes from Not tested to refused to Ready, each surviving a reload', async ({ page }) => {
    const upstream = await startMockUpstream()
    try {
      const apiKey = ['sk', 'e2e', 'probe', 'upstream', 'key'].join('-')
      const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
      await signInAsAdmin(page)
      await page.getByRole('link', { name: 'Accounts' }).click()
      await expect(page.getByText('No accounts yet')).toBeVisible()

      await page.getByRole('button', { name: 'Add account' }).first().click()
      const addDialog = page.getByRole('dialog', { name: 'Add account' })
      await addDialog.getByLabel('Name').fill('Probe Upstream')
      // The plain OpenAI vendor only takes public https hosts, so a local upstream has to be this one.
      await addDialog.getByLabel('Vendor').click()
      await page.getByRole('option', { name: 'OpenAI-compatible' }).click()
      await addDialog.getByLabel('API key').fill(apiKey)
      await addDialog.getByLabel('Base URL').fill(upstream.baseUrl)
      await addDialog.getByRole('button', { name: 'Add account' }).click()
      await expect(addDialog).toBeHidden()

      const row = rowOf(visibleSection(page, 'Accounts'), 'Probe Upstream')
      const ready = row.getByText('Ready', { exact: true })
      const refused = row.getByRole('button', { name: /^API key refused/ })
      const testButton = row.getByRole('button', { name: 'Test Probe Upstream' })
      await expect(row.getByText('Not tested', { exact: true })).toBeVisible()
      await expect(ready).toHaveCount(0)
      expect(upstream.calls).toEqual([])

      await testButton.click()
      await expect(refused).toBeVisible()
      await expect(row.getByText('Not tested', { exact: true })).toHaveCount(0)
      expect(upstream.calls).toEqual([{ url: '/v1/models', authorization: `Bearer ${apiKey}` }])

      await refused.click()
      const details = page.getByRole('dialog').filter({ hasText: 'API key error' })
      await expect(details.getByText('API key error', { exact: true })).toBeVisible()
      await expect(details.getByText('HTTP 401: Incorrect API key provided: [key]', { exact: true })).toBeVisible()
      await expect(page.getByText(apiKey)).toHaveCount(0)

      await page.reload()
      await expect(refused).toBeVisible()
      await expect(ready).toHaveCount(0)

      upstream.answer.accepts = true
      await testButton.click()
      await expect(ready).toBeVisible()
      await expect(refused).toHaveCount(0)
      expect(upstream.calls).toHaveLength(2)

      await page.reload()
      await expect(ready).toBeVisible()
      await expect(refused).toHaveCount(0)
      // Both states came from the database: reloading asked the upstream nothing.
      expect(upstream.calls).toHaveLength(2)
      tracker.assertClean()
    } finally {
      await stopMockUpstream(upstream)
    }
  })

  test('stale saves keep the draft, reload the latest version and then succeed in all three dialogs', async ({
    page,
    request
  }) => {
    const account = await seedAccount({ name: 'Conflict Account' })
    const model = await seedModelRoute({ modelName: 'conflict-model', upstreamModel: 'mock-gpt' })
    const token = await seedAccessToken('Conflict Token')
    const tracker = trackUnexpectedErrors(page, {
      allowInitialAuthProbe: true,
      expectedFailures: [
        conflictOn('accounts', account.id),
        conflictOn('models', model.id),
        conflictOn('tokens', token.id)
      ]
    })
    await signInAsAdmin(page)
    await page.getByRole('link', { name: 'Accounts' }).click()

    await test.step('AccountFormDialog', async () => {
      const accounts = visibleSection(page, 'Accounts')
      await accounts.getByRole('button', { name: 'Edit Conflict Account' }).click()
      await walkThroughConflict(request, {
        resource: 'accounts',
        id: account.id,
        dialog: page.getByRole('dialog', { name: 'Edit account' }),
        nameLabel: 'Name',
        nameKey: 'name',
        savedName: 'Conflict Account',
        draftName: 'Renamed Account',
        elsewhere: { key: 'priority', label: 'Priority (lower is tried first)', value: 77 }
      })
      await expect(rowOf(accounts, 'Renamed Account').getByText('77', { exact: true })).toBeVisible()
    })

    await test.step('ModelRouteDialog', async () => {
      await page.getByRole('tab', { name: 'Models' }).click()
      const models = visibleSection(page, 'Models')
      await models.getByRole('button', { name: 'Edit conflict-model' }).click()
      await walkThroughConflict(request, {
        resource: 'models',
        id: model.id,
        dialog: page.getByRole('dialog', { name: 'Edit model' }),
        nameLabel: 'Model name clients send',
        nameKey: 'modelName',
        savedName: 'conflict-model',
        draftName: 'renamed-model',
        elsewhere: { key: 'inputPer1M', label: 'Input price, USD per 1M tokens', value: 7.5 }
      })
      await expect(rowOf(models, 'renamed-model')).toBeVisible()
    })

    await test.step('TokenFormDialog', async () => {
      await page.getByRole('link', { name: 'Tokens' }).click()
      const tokens = visibleSection(page, 'Access tokens')
      await tokens.getByRole('button', { name: 'Edit Conflict Token' }).click()
      await walkThroughConflict(request, {
        resource: 'tokens',
        id: token.id,
        dialog: page.getByRole('dialog', { name: 'Edit token' }),
        nameLabel: 'Name',
        nameKey: 'name',
        savedName: 'Conflict Token',
        draftName: 'Renamed Token',
        elsewhere: { key: 'rpmLimit', label: 'Requests per minute', value: 33 }
      })
      await expect(rowOf(tokens, 'Renamed Token')).toBeVisible()
    })
    tracker.assertClean()
  })

  test('stale switches show the latest version, and a failed model lookup recovers with Retry', async ({
    page,
    request
  }) => {
    const account = await seedAccount({ name: 'Switch Account' })
    const model = await seedModelRoute({ modelName: 'switch-model', upstreamModel: 'mock-gpt' })
    const lookupModel = await seedModelRoute({ modelName: 'lookup-model', upstreamModel: 'mock-gpt' })
    const tracker = trackUnexpectedErrors(page, {
      allowInitialAuthProbe: true,
      expectedFailures: [
        conflictOn('accounts', account.id),
        conflictOn('models', model.id),
        { method: 'GET', pathname: '/api/models', status: 500, minHits: 1, maxHits: 1 }
      ]
    })
    await signInAsAdmin(page)
    await page.getByRole('link', { name: 'Accounts' }).click()

    await test.step('AccountsTable switch', async () => {
      const row = rowOf(visibleSection(page, 'Accounts'), 'Switch Account')
      const enabled = row.getByRole('switch', { name: 'Switch Account enabled' })
      await expect(row.getByText('100', { exact: true })).toBeVisible()
      await editElsewhere(request, 'accounts', account.id, { priority: 55 })

      await enabled.click()
      const conflict = toastWith(page, 'Not changed: Account was modified concurrently')
      await expect(conflict).toContainText('Showing the latest version.')
      await expect(row.getByText('55', { exact: true })).toBeVisible()
      await expect(enabled).toHaveAttribute('aria-checked', 'true')
      expect(await fetchRow(request, 'accounts', account.id)).toMatchObject({ enabled: true, version: 1 })

      // The refresh brought the new version along, so the same click now goes through.
      await enabled.click()
      await expect(enabled).toHaveAttribute('aria-checked', 'false')
      expect(await fetchRow(request, 'accounts', account.id)).toMatchObject({ enabled: false, version: 2 })
    })

    await test.step('ModelsTable switch', async () => {
      await page.getByRole('tab', { name: 'Models' }).click()
      const row = rowOf(visibleSection(page, 'Models'), 'switch-model')
      const enabled = row.getByRole('switch', { name: 'switch-model enabled' })
      await expect(row.getByText('Tools', { exact: true })).toBeVisible()
      await editElsewhere(request, 'models', model.id, { supportsTools: false })

      await enabled.click()
      const conflict = toastWith(page, 'Not changed: Model route was modified concurrently')
      await expect(conflict).toContainText('Showing the latest version.')
      await expect(row.getByText('No tools', { exact: true })).toBeVisible()
      await expect(enabled).toHaveAttribute('aria-checked', 'true')
      expect(await fetchRow(request, 'models', model.id)).toMatchObject({ enabled: true, version: 1 })

      await enabled.click()
      await expect(enabled).toHaveAttribute('aria-checked', 'false')
      expect(await fetchRow(request, 'models', model.id)).toMatchObject({ enabled: false, version: 2 })
    })

    await test.step('TokenFormDialog model lookup', async () => {
      await page.route('**/api/models', (route) =>
        route.fulfill({ status: 500, json: { error: { message: 'Injected model lookup outage' } } })
      )
      await page.getByRole('link', { name: 'Tokens' }).click()
      await page.getByRole('button', { name: 'Create token' }).first().click()
      const dialog = page.getByRole('dialog', { name: 'Create token' })
      await dialog.getByLabel('All enabled models').click()

      const lookupAlert = dialog.getByRole('alert').filter({ hasText: 'Could not load models' })
      const picker = dialog.getByRole('combobox', { name: 'Choose allowed models' })
      await expect(lookupAlert).toContainText('Injected model lookup outage')
      await expect(picker).toHaveCount(0)

      await page.unroute('**/api/models')
      await lookupAlert.getByRole('button', { name: 'Retry' }).click()
      await expect(lookupAlert).toBeHidden()
      await picker.click()
      // Only what is enabled is offered: switch-model was turned off above.
      await expect(page.getByRole('option')).toHaveText([lookupModel.modelName])
      await page.getByRole('option', { name: lookupModel.modelName }).click()
      await expect(picker).toHaveText('1 selected')
    })
    tracker.assertClean()
  })
})
