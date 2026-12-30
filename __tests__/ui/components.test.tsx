import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { RouteErrorFallback } from '@/app/App'
import type { Account, RequestLogRow, Token } from '@/app/api-client'
import { AdminSignIn } from '@/app/auth'
import { AccountStatus } from '@/app/layout'
import { MultiCombobox } from '@/components/ui/multi-combobox'
import { AccountsTable } from '@/pages/accounts/AccountsTable'
import { TokensTable } from '@/pages/tokens/TokensTable'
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
  createdAt: '2026-12-29T00:00:00.000Z'
}

const sampleLog429: RequestLogRow = {
  id: 'log-429',
  createdAt: '2026-12-30T01:00:00.000Z',
  requestedModel: 'claude-sonnet',
  upstreamModel: 'claude-sonnet',
  accountId: 'acc-1',
  accessTokenId: 'tok-1',
  status: 429,
  errorCode: 'rate_limit_exceeded',
  inputTokens: 120,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  durationMs: 240,
  failoverCount: 1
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
            inputTokens: 12000,
            outputTokens: 3400,
            cacheReadTokens: 800,
            cacheWriteTokens: 200,
            costUsd: 0.1234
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
