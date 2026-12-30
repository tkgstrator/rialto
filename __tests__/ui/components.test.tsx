import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { RouteErrorFallback } from '@/app/App'
import type { Account, ModelRoute, RequestLogRow, Token } from '@/app/api-client'
import { AdminSignIn, AdminTokenField } from '@/app/auth'
import { AccountStatus } from '@/app/layout'
import { MultiCombobox } from '@/components/ui/multi-combobox'
import { AccountsTable } from '@/pages/accounts/AccountsTable'
import { ModelsTable } from '@/pages/accounts/ModelsTable'
import { TokensTable } from '@/pages/tokens/TokensTable'
import { AccountHealthCard } from '@/pages/UsagePage'
import { LogCard, LogRow } from '@/pages/usage/log-helpers'
import { LogStatusBadges } from '@/pages/usage/RequestLogsTable'
import { ModelBreakdown } from '@/pages/usage/UsageCharts'

const sampleAccount: Account = {
  id: 'acc-1',
  name: 'Claude CLI Main',
  kind: 'cli_harness',
  vendor: 'claude_cli',
  enabled: true,
  priority: 100,
  baseUrl: null,
  configDir: 'claude_cli/acc-1',
  hasSecret: false,
  authStatus: 'unknown',
  authError: null,
  authCheckedAt: '2026-12-30T00:00:00.000Z',
  cooldownUntil: null,
  cooldownReason: null,
  consecutiveFailures: 0,
  quotaJson: null,
  quotaUpdatedAt: null,
  version: 1,
  updatedAt: '2026-12-30T00:00:00.000Z'
}

const sampleKeyAccount: Account = {
  ...sampleAccount,
  id: 'acc-2',
  name: 'Anthropic Key',
  kind: 'api_key',
  vendor: 'anthropic',
  configDir: null,
  hasSecret: true,
  authCheckedAt: null
}

const renderAccounts = (accounts: Account[], harnesses: Parameters<typeof AccountsTable>[0]['harnesses']): string =>
  renderToStaticMarkup(
    <AccountsTable
      accounts={accounts}
      harnesses={harnesses}
      reload={async () => undefined}
      onEdit={() => undefined}
      onSignIn={() => undefined}
      onConfirm={() => undefined}
    />
  )

const sampleToken: Token = {
  id: 'tok-1',
  name: 'Local Dev',
  prefix: 'rlt_dev1',
  restrictModels: true,
  allowedModels: ['claude-sonnet'],
  rpmLimit: 60,
  tpmLimit: 100_000,
  expiresAt: null,
  lastUsedAt: null,
  requestCount: 12,
  createdAt: '2026-12-29T00:00:00.000Z',
  version: 1
}

const sampleLog429: RequestLogRow = {
  id: 'log-429',
  createdAt: '2026-12-30T01:00:00.000Z',
  requestedModel: 'claude-sonnet',
  upstreamModel: 'claude-sonnet',
  accountId: 'acc-1',
  accessTokenId: 'tok-1',
  vendor: 'claude_cli',
  surface: 'anthropic',
  modality: 'chat',
  status: 429,
  errorCode: 'rate_limit_exceeded',
  inputTokens: 120,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  durationMs: 240,
  failoverCount: 1,
  isTerminal: true
}

const renderLog = (log: RequestLogRow): { row: string; card: string } => {
  const props = {
    log,
    accountName: 'Claude CLI Main',
    tokenLabel: { primary: 'Local Dev', prefix: 'rlt', muted: false }
  }
  return {
    row: renderToStaticMarkup(
      <table>
        <tbody>
          <LogRow {...props} />
        </tbody>
      </table>
    ),
    card: renderToStaticMarkup(<LogCard {...props} />)
  }
}

describe('UI component accessibility & responsive markup', () => {
  test('RouteErrorFallback renders an accessible alert heading and primary Reload page button', () => {
    const html = renderToStaticMarkup(
      <RouteErrorFallback error={new Error('Failed to fetch dynamically imported module')} />
    )
    expect(html).toContain('role="alert"')
    expect(html).toContain('<h1 ')
    expect(html).toContain('This page could not be loaded')
    expect(html).toContain('Failed to fetch dynamically imported module')
    expect(html).toContain('Reload page')
    expect(html).toContain('type="button"')
  })

  test('AdminSignIn renders a <main> landmark and <h1> heading', () => {
    const html = renderToStaticMarkup(<AdminSignIn onSignedIn={() => undefined} />)
    expect(html).toContain('<main ')
    expect(html).toContain('<h1 ')
    expect(html).toContain('Sign in to Rialto')
  })

  test('the admin token field ties an inline alert to the input and reserves its height', () => {
    const renderField = (error: string | null) =>
      renderToStaticMarkup(<AdminTokenField token='wrong' error={error} onChange={() => undefined} />)

    const failed = renderField('Invalid admin token.')
    const describedBy = /aria-describedby="([^"]+)"/.exec(failed)
    expect(describedBy).not.toBeNull()
    expect(failed).toContain(`<p id="${describedBy?.[1]}" role="alert">Invalid admin token.</p>`)
    expect(failed).toContain('aria-invalid="true"')
    expect(failed).toContain('min-h-5')

    const clean = renderField(null)
    expect(clean).toContain('min-h-5')
    expect(clean).toContain('aria-invalid="false"')
    expect(clean).not.toContain('role="alert"')
    expect(clean).not.toContain('aria-describedby')
  })

  test('only a billed attempt that was retried carries the Retry badge, in both layouts', () => {
    const retried = renderLog({ ...sampleLog429, isTerminal: false })
    expect(retried.row).toContain('>Retry</span>')
    expect(retried.card).toContain('>Retry</span>')

    const terminal = renderLog(sampleLog429)
    expect(terminal.row).not.toContain('>Retry</span>')
    expect(terminal.card).not.toContain('>Retry</span>')
  })

  test('LogRow shows the cache line only when tokens were cached', () => {
    const counted = { ...sampleLog429, inputTokens: 1850, outputTokens: 640 }
    expect(renderLog(counted).row).toContain('1,850 / 640')
    expect(renderLog(counted).row).not.toContain(' cache</div>')
    expect(renderLog({ ...counted, cacheReadTokens: 1000, cacheWriteTokens: 200 }).row).toContain('1,200 cache</div>')
  })

  test('AccountHealthCard puts the vendor on its own line whatever the name length', () => {
    for (const name of ['Codex', 'production-primary-openai-east-us-cluster-01']) {
      const html = renderToStaticMarkup(
        <MemoryRouter>
          <AccountHealthCard account={{ ...sampleAccount, name }} />
        </MemoryRouter>
      )
      expect(html).toContain(
        `<div class="flex max-w-full flex-col"><span class="font-medium break-words" title="${name}">${name}</span><span class="text-xs text-muted-foreground">Claude CLI</span></div>`
      )
    }
  })

  test('AccountStatus and LogStatusBadges include visible status text in Popover trigger aria-labels', () => {
    const presentHtml = renderToStaticMarkup(<AccountStatus account={sampleAccount} probeState='present' />)
    expect(presentHtml).toContain('Credentials found')
    expect(presentHtml).not.toContain('Needs sign-in')

    const invalidHtml = renderToStaticMarkup(
      <AccountStatus account={{ ...sampleAccount, authStatus: 'invalid', authError: 'Session expired' }} />
    )
    expect(invalidHtml).toContain('type="button"')
    expect(invalidHtml).toContain('aria-label="Sign-in refused — View error details for Claude CLI Main"')
    expect(invalidHtml).not.toContain('title="Session expired"')

    const cooldownHtml = renderToStaticMarkup(
      <AccountStatus
        account={{
          ...sampleAccount,
          authStatus: 'live',
          cooldownUntil: '2026-12-30T05:00:00.000Z',
          cooldownReason: 'Rate limited'
        }}
      />
    )
    expect(cooldownHtml).toContain('type="button"')
    expect(cooldownHtml).toContain('aria-label="Cooling down — View error details for Claude CLI Main"')
    expect(cooldownHtml).not.toContain('title="Rate limited"')

    const errorLogHtml = renderToStaticMarkup(<LogStatusBadges log={sampleLog429} />)
    expect(errorLogHtml).toContain('type="button"')
    expect(errorLogHtml).toContain('aria-label="429 — View error details"')
  })

  test('AccountStatus shows an API key as Not tested, Ready or refused', () => {
    const untested = renderToStaticMarkup(<AccountStatus account={sampleKeyAccount} />)
    expect(untested).toContain('Not tested')
    expect(untested).not.toContain('Ready')

    const live = renderToStaticMarkup(<AccountStatus account={{ ...sampleKeyAccount, authStatus: 'live' }} />)
    expect(live).toContain('Ready')

    const refused = renderToStaticMarkup(
      <AccountStatus account={{ ...sampleKeyAccount, authStatus: 'invalid', authError: '401 Unauthorized' }} />
    )
    expect(refused).toContain('aria-label="API key refused — View error details for Anthropic Key"')
    expect(refused).not.toContain('Sign-in refused')
  })

  test('AccountsTable offers Test to API-key accounts only, in both layouts', () => {
    const keyHtml = renderAccounts([sampleKeyAccount], undefined)
    expect(keyHtml.split('aria-label="Test Anthropic Key"')).toHaveLength(3)
    expect(keyHtml).not.toContain('aria-label="Sign in Anthropic Key"')
    expect(keyHtml).not.toContain('aria-label="Probe Anthropic Key"')
    expect(renderAccounts([sampleAccount], undefined)).not.toContain('aria-label="Test Claude CLI Main"')
  })

  test('AccountsTable reserves the CLI versions row before the versions arrive', () => {
    const pending = renderAccounts([sampleKeyAccount], undefined)
    expect(pending).toContain('aria-label="Installed CLI harnesses"')
    expect(pending).toContain('min-h-[28px]')
    expect(pending).not.toContain('Not installed')

    const loaded = renderAccounts([sampleKeyAccount], { claude_cli: '2.1.0', codex_cli: null, agy_cli: null })
    expect(loaded).toContain('min-h-[28px]')
    expect(loaded).toContain('2.1.0')
    expect(loaded).toContain('Not installed')
  })

  test('AccountsTable tells a gated agy CLI apart from a missing one', () => {
    const render = (agy: string | null) =>
      renderAccounts([sampleKeyAccount], { claude_cli: '2.1.0', codex_cli: '0.180.0', agy_cli: agy })

    const gated = render('disabled')
    expect(gated).toContain('agy CLI: Disabled')
    expect(gated).not.toContain('Not installed')

    const missing = render(null)
    expect(missing).toContain('agy CLI: Not installed')
    expect(missing).not.toContain('Disabled')
  })

  test('ModelsTable shows the Tools badge only when an enabled API-key target can serve tools', () => {
    const target = (id: string, vendor: Account['vendor'], enabled = true): ModelRoute['targets'][number] => ({
      id,
      vendor,
      accountId: null,
      upstreamModel: 'claude-sonnet',
      priority: 1,
      enabled
    })
    const renderModel = (targets: ModelRoute['targets']) =>
      renderToStaticMarkup(
        <ModelsTable
          models={[
            {
              id: 'model-1',
              modelName: 'claude-sonnet',
              enabled: true,
              modality: 'chat',
              supportsTools: true,
              inputPer1M: null,
              outputPer1M: null,
              targets,
              version: 1
            }
          ]}
          accounts={[]}
          reload={async () => undefined}
          onEdit={() => undefined}
          onConfirm={() => undefined}
        />
      )

    for (const targets of [
      [target('cli', 'claude_cli')],
      [target('cli', 'claude_cli'), target('off', 'anthropic', false)]
    ]) {
      const html = renderModel(targets)
      expect(html).not.toContain('>Tools</span>')
      expect(html.split('>Text only</span>')).toHaveLength(3)
    }

    for (const targets of [[target('key', 'anthropic')], [target('cli', 'claude_cli'), target('key', 'anthropic')]]) {
      const html = renderModel(targets)
      expect(html.split('>Tools</span>')).toHaveLength(3)
      expect(html).not.toContain('Text only')
    }
  })

  test('MultiCombobox sets button types, remove aria-labels, aria-invalid, and theme-safe hover', () => {
    const html = renderToStaticMarkup(
      <MultiCombobox
        options={[{ label: 'Claude Sonnet', value: 'claude-sonnet' }]}
        value={['claude-sonnet']}
        onChange={() => undefined}
        ariaLabel='Choose allowed models'
        ariaInvalid
      />
    )
    expect(html).toContain('aria-label="Remove Claude Sonnet"')
    expect(html).toContain('aria-label="Choose allowed models"')
    expect(html).toContain('aria-invalid="true"')
    expect(html).not.toContain('hover:bg-gray-200')
    expect(html).not.toContain('hover:scale-[1.02]')
  })

  test('AccountsTable merges Sign-in into Status and renders both desktop and mobile views', () => {
    const html = renderToStaticMarkup(
      <AccountsTable
        accounts={[sampleAccount]}
        harnesses={{ claude_cli: '2.1.0', codex_cli: null, agy_cli: null }}
        reload={async () => undefined}
        onEdit={() => undefined}
        onSignIn={() => undefined}
        onConfirm={() => undefined}
      />
    )
    expect(html).toContain('>Status<')
    expect(html).not.toContain('>Sign-in<')
    expect(html).toContain('hidden xl:block')
    expect(html).toContain('xl:hidden')
    expect(html).toContain('aria-label="Sign in Claude CLI Main"')
    expect(html).toContain('aria-label="Probe Claude CLI Main"')
    expect(html).toContain('aria-label="Claude CLI Main enabled"')
  })

  test('TokensTable renders responsive mobile card list and outlined destructive Delete', () => {
    const html = renderToStaticMarkup(
      <TokensTable
        tokens={[sampleToken]}
        pendingIds={new Set()}
        onEdit={() => undefined}
        onRotate={() => undefined}
        onDelete={() => undefined}
      />
    )
    expect(html).toContain('hidden md:block')
    expect(html).toContain('md:hidden')
    expect(html).toContain('>Expires</dt>')
    expect(html).toContain('aria-label="Rotate Local Dev"')
    expect(html).toContain('aria-label="Edit Local Dev"')
    expect(html).toContain('aria-label="Delete Local Dev"')
    expect(html).toContain('border-destructive/40 text-destructive')
  })

  test('ModelBreakdown renders desktop table and mobile stacked list', () => {
    const html = renderToStaticMarkup(
      <ModelBreakdown
        models={[
          {
            model: 'claude-sonnet',
            requests: 42,
            errors: 1,
            failoverCount: 0,
            inputTokens: 12000,
            outputTokens: 3400,
            cacheReadTokens: 800,
            cacheWriteTokens: 200,
            costUsd: 0.1234,
            unpricedRequests: 0
          }
        ]}
      />
    )
    expect(html).toContain('hidden md:block')
    expect(html).toContain('md:hidden')
    expect(html).toContain('Requests · Errors')
    expect(html).toContain('claude-sonnet')
  })
})
