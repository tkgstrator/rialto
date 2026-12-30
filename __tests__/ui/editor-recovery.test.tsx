import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { type Account, ApiError, api, type ModelRoute, type Token } from '@/app/api-client'
import { type ModelEditing, saveModel, toModelDraft } from '@/pages/accounts/model-route-draft'
import { attemptSave, ConflictAlert } from '@/pages/save-conflict'
import { type ModelLookup, TokenForm, updateToken } from '@/pages/tokens/TokenFormDialog'
import { AccountHealthCard } from '@/pages/UsagePage'

const token: Token = {
  id: 'tok-1',
  name: 'Local Dev',
  prefix: 'rlt_dev1',
  restrictModels: true,
  allowedModels: ['claude-sonnet'],
  rpmLimit: null,
  tpmLimit: null,
  expiresAt: null,
  lastUsedAt: null,
  requestCount: 0,
  createdAt: '2026-12-29T00:00:00.000Z',
  version: 3
}

const route: ModelRoute = {
  id: 'route-1',
  modelName: 'claude-sonnet',
  enabled: true,
  modality: 'chat',
  supportsTools: true,
  inputPer1M: null,
  outputPer1M: null,
  targets: [
    {
      id: 'target-a',
      vendor: 'anthropic',
      accountId: null,
      upstreamModel: 'claude-sonnet',
      priority: 100,
      enabled: true
    }
  ],
  version: 7
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const answerWith = (status: number, body: unknown) => {
  const sent: { url: string; method: string | undefined; body: unknown }[] = []
  const stub = async (url: string | URL | Request, init?: RequestInit) => {
    const payload: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    sent.push({ url: String(url), method: init?.method, body: payload })
    return Response.json(body, { status })
  }
  globalThis.fetch = Object.assign(stub, { preconnect: realFetch.preconnect })
  return sent
}

const tokenDraft = {
  name: 'Renamed',
  allModels: false,
  models: ['claude-sonnet'],
  rpm: '',
  tpm: '',
  expiry: ''
}

const stale = { error: { message: 'Modified concurrently.' } }

const renderTokenForm = (lookup: Partial<ModelLookup>): string =>
  renderToStaticMarkup(
    <TokenForm
      editing={{ mode: 'edit', token }}
      enabledModels={[]}
      modelsLoading={false}
      modelsError={null}
      onRetryModels={() => undefined}
      onStale={() => undefined}
      onSaved={() => undefined}
      onCancel={() => undefined}
      {...lookup}
    />
  )

describe('token allowlist while the model lookup is not ready', () => {
  test('a failed lookup is an alert with Retry, not an empty selector', () => {
    const html = renderTokenForm({ modelsError: 'The request failed (500).' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('Could not load models')
    expect(html).toContain('The request failed (500).')
    expect(html).toContain('>Retry</button>')
    expect(html).not.toContain('Choose allowed models')
    // The access mode stays "restricted".
    expect(html).toContain('aria-checked="false"')
  })

  test('a lookup in flight says so instead of showing an empty selector', () => {
    const html = renderTokenForm({ modelsLoading: true })
    expect(html).toContain('Loading models…')
    expect(html).not.toContain('Choose allowed models')
  })

  test('the saved allowlist is still selected once the lookup succeeds', () => {
    const html = renderTokenForm({ enabledModels: ['claude-sonnet'] })
    expect(html).toContain('aria-label="Choose allowed models"')
    expect(html).toContain('aria-label="Remove claude-sonnet"')
  })
})

describe('versioned writes', () => {
  test('a token edit, a rotation and a route edit send the version they were based on', async () => {
    const sent = answerWith(409, stale)
    await expect(updateToken(token, tokenDraft)).rejects.toBeInstanceOf(ApiError)
    await expect(api.tokens.rotate(token.id, { expectedVersion: 3 })).rejects.toMatchObject({ status: 409 })
    const editing: ModelEditing = { mode: 'edit', model: route }
    await expect(saveModel(editing, toModelDraft(editing))).rejects.toMatchObject({ status: 409 })

    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'PATCH /api/tokens/tok-1',
      'POST /api/tokens/tok-1/rotate',
      'PATCH /api/models/route-1'
    ])
    expect(sent.map((call) => call.body)).toMatchObject([
      { expectedVersion: 3 },
      { expectedVersion: 3 },
      { expectedVersion: 7 }
    ])
  })

  test('a row without a version is written without expectedVersion', async () => {
    const sent = answerWith(409, stale)
    await expect(updateToken({ ...token, version: undefined }, tokenDraft)).rejects.toBeInstanceOf(ApiError)
    const editing: ModelEditing = { mode: 'edit', model: { ...route, version: undefined } }
    await expect(saveModel(editing, toModelDraft(editing))).rejects.toBeInstanceOf(ApiError)
    for (const call of sent) expect(call.body).not.toHaveProperty('expectedVersion')
    expect(sent).toHaveLength(2)
  })

  test('only a 409 to a versioned write is handed back as a conflict', async () => {
    answerWith(409, stale)
    const write = () => updateToken(token, tokenDraft)
    expect(await attemptSave(write, 'Saved', true)).toEqual({ status: 'conflict', message: 'Modified concurrently.' })
    expect(await attemptSave(write, 'Saved', false)).toEqual({ status: 'failed' })

    answerWith(500, { error: { message: 'Broken.' } })
    expect(await attemptSave(write, 'Saved', true)).toEqual({ status: 'failed' })

    expect(await attemptSave(async () => undefined, 'Saved', true)).toEqual({ status: 'saved' })
  })

  test('ConflictAlert names the problem, keeps the draft and offers Reload latest', () => {
    const html = renderToStaticMarkup(
      <ConflictAlert message='Modified concurrently.' reloading={false} onReload={() => undefined} />
    )
    expect(html).toContain('role="alert"')
    expect(html).toContain('Modified concurrently. Your edits are still here.')
    expect(html).toContain('>Reload latest</button>')
  })
})

describe('AccountHealthCard', () => {
  const account: Account = {
    id: 'acc-1',
    name: 'Claude Max Personal Subscription (backup)',
    kind: 'cli_harness',
    vendor: 'claude_cli',
    enabled: true,
    priority: 100,
    baseUrl: null,
    configDir: null,
    hasSecret: false,
    authStatus: 'live',
    authError: null,
    authCheckedAt: null,
    cooldownUntil: null,
    cooldownReason: null,
    consecutiveFailures: 0,
    quotaJson: null,
    quotaUpdatedAt: null,
    version: 1,
    updatedAt: '2026-12-30T00:00:00.000Z'
  }

  test('wraps a long account name and carries it in full as a title', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AccountHealthCard account={account} />
      </MemoryRouter>
    )
    expect(html).toContain(`title="${account.name}"`)
    expect(html).toContain('break-words')
    expect(html).not.toContain('truncate')
  })
})
