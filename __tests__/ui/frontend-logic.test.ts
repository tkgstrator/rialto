import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  addPendingId,
  clearAccountProbeCache,
  executeConfirmation,
  readAccountProbeState,
  recordAccountProbeState,
  removePendingId,
  resolveAccountStatus,
  routeTitle
} from '@/app/ui-helpers'
import { applyLoginStarted, applyLoginStatus, INITIAL_HEADLESS_LOGIN_STATE } from '@/pages/accounts/cli-login-state'
import { buildApiBaseUrl, buildCurlSnippet } from '@/pages/tokens/SecretDialog'
import { modelSummary } from '@/pages/tokens/TokensTable'

const oklchToLinearSrgb = (L: number, C: number, hDeg: number): [number, number, number] => {
  const h = (hDeg * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    Math.min(1, Math.max(0, 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    Math.min(1, Math.max(0, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    Math.min(1, Math.max(0, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s))
  ]
}

const luminance = ([r, g, b]: [number, number, number]): number => 0.2126 * r + 0.7152 * g + 0.0722 * b

const contrastRatio = (c1: [number, number, number], c2: [number, number, number]): number => {
  const l1 = luminance(c1)
  const l2 = luminance(c2)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

const parseOklchToken = (block: string, token: string): [number, number, number] => {
  const pattern = new RegExp(`${token}:\\s*oklch\\(([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)\\)`)
  const match = pattern.exec(block)
  if (match === null) throw new Error(`Missing oklch token ${token}`)
  return oklchToLinearSrgb(Number(match[1]), Number(match[2]), Number(match[3]))
}

const extractBlock = (css: string, selector: string): string => {
  const start = css.indexOf(`\n${selector} {`)
  if (start === -1) throw new Error(`Missing CSS block ${selector}`)
  const end = css.indexOf('\n}', start)
  return css.slice(start, end)
}

describe('routeTitle', () => {
  test('maps each route to its document title', () => {
    expect(routeTitle('/')).toBe('Usage · Rialto')
    expect(routeTitle('/tokens')).toBe('Tokens · Rialto')
    expect(routeTitle('/accounts')).toBe('Accounts · Rialto')
    expect(routeTitle('/unknown')).toBe('Usage · Rialto')
  })
})

describe('resolveAccountStatus & probe cache', () => {
  const baseCli = {
    id: 'acc-cli',
    enabled: true,
    kind: 'cli_harness' as const,
    authStatus: 'unknown' as const,
    authError: null,
    authCheckedAt: '2026-12-30T00:00:00.000Z',
    cooldownUntil: null,
    cooldownReason: null
  }

  test('distinguishes CLI Credentials found from Needs sign-in', () => {
    expect(resolveAccountStatus(baseCli)).toMatchObject({
      kind: 'needs_sign_in',
      label: 'Needs sign-in',
      needsAttention: true
    })
    expect(resolveAccountStatus(baseCli, 'present')).toMatchObject({
      kind: 'credentials_found',
      label: 'Credentials found',
      needsAttention: false
    })
  })

  test('prioritizes disabled, invalid, and cooldown states with details', () => {
    expect(resolveAccountStatus({ ...baseCli, enabled: false })).toMatchObject({ kind: 'disabled', label: 'Disabled' })
    expect(resolveAccountStatus({ ...baseCli, authStatus: 'invalid', authError: 'Token expired' })).toMatchObject({
      kind: 'invalid',
      label: 'Sign-in refused',
      detail: 'Token expired',
      needsAttention: true
    })
    expect(
      resolveAccountStatus({
        ...baseCli,
        authStatus: 'live',
        cooldownUntil: '2026-12-30T05:00:00.000Z',
        cooldownReason: '429 Too Many Requests'
      })
    ).toMatchObject({
      kind: 'cooldown',
      label: 'Cooling down',
      detail: '429 Too Many Requests',
      needsAttention: true
    })
  })

  test('never reports an untested API key as Ready', () => {
    const untested = { ...baseCli, kind: 'api_key' as const }
    expect(resolveAccountStatus(untested)).toEqual({
      kind: 'not_tested',
      label: 'Not tested',
      detail: null,
      needsAttention: false
    })
    expect(resolveAccountStatus(untested, 'present').label).toBe('Not tested')
    expect(resolveAccountStatus({ ...untested, authStatus: 'live' })).toMatchObject({ kind: 'ready', label: 'Ready' })
  })

  test('words a refusal by account kind', () => {
    const refused = { ...baseCli, authStatus: 'invalid' as const, authError: '401 Unauthorized' }
    expect(resolveAccountStatus({ ...refused, kind: 'api_key' })).toMatchObject({
      kind: 'invalid',
      label: 'API key refused',
      detail: '401 Unauthorized',
      needsAttention: true
    })
    expect(resolveAccountStatus(refused)).toMatchObject({ kind: 'invalid', label: 'Sign-in refused' })
  })

  test('probe cache stores present state and invalidates when authCheckedAt or authStatus changes', () => {
    clearAccountProbeCache()
    recordAccountProbeState(baseCli.id, 'present', baseCli.authCheckedAt)
    expect(readAccountProbeState(baseCli)).toBe('present')
    expect(readAccountProbeState({ ...baseCli, authCheckedAt: '2026-12-30T01:00:00.000Z' })).toBeUndefined()
    expect(readAccountProbeState({ ...baseCli, authStatus: 'live' })).toBeUndefined()
    recordAccountProbeState(baseCli.id, 'invalid', baseCli.authCheckedAt)
    expect(readAccountProbeState(baseCli)).toBeUndefined()
  })
})

describe('concurrent pending ID sets & async ConfirmDialog runner', () => {
  test('tracks concurrent per-row pending IDs without clobbering siblings', () => {
    const empty: ReadonlySet<string> = new Set()
    const withA = addPendingId(empty, 'row-a')
    const withAB = addPendingId(withA, 'row-b')
    expect(withAB.has('row-a')).toBe(true)
    expect(withAB.has('row-b')).toBe(true)
    const onlyB = removePendingId(withAB, 'row-a')
    expect(onlyB.has('row-a')).toBe(false)
    expect(onlyB.has('row-b')).toBe(true)
  })

  test('keeps ConfirmDialog open on false or thrown error and closes only on true', async () => {
    expect(await executeConfirmation(async () => true)).toEqual({ close: true, error: undefined })
    expect(await executeConfirmation(async () => false)).toEqual({ close: false, error: undefined })
    const boom = new Error('network failed')
    expect(
      await executeConfirmation(async () => {
        throw boom
      })
    ).toEqual({ close: false, error: boom })
  })
})

describe('CliLoginDialog retained-outcome guard', () => {
  const instructions = { url: 'https://auth.example.com/device', userCode: 'ABCD-1234', needsCode: false }

  test('ignores pre-existing terminal outcomes when dialog opens', () => {
    const signedIn = applyLoginStatus(INITIAL_HEADLESS_LOGIN_STATE, {
      active: false,
      instructions: null,
      outcome: { status: 'signed-in' }
    })
    expect(signedIn.completedInSession).toBe(false)
    expect(signedIn.next.retainedOutcome).toEqual({ status: 'signed-in' })
    expect(signedIn.next.active).toBe(false)

    const failed = applyLoginStatus(INITIAL_HEADLESS_LOGIN_STATE, {
      active: false,
      instructions: null,
      outcome: { status: 'failed', reason: 'Timed out' }
    })
    expect(failed.completedInSession).toBe(false)
    expect(failed.next.retainedOutcome).toEqual({ status: 'failed', reason: 'Timed out' })
  })

  test('completes only when a login started or joined in this session transitions to signed-in', () => {
    const started = applyLoginStarted(instructions)
    expect(started.startedInSession).toBe(true)
    expect(started.active).toBe(true)

    const done = applyLoginStatus(started, {
      active: false,
      instructions: null,
      outcome: { status: 'signed-in' }
    })
    expect(done.completedInSession).toBe(true)
    expect(done.next.active).toBe(false)

    const joined = applyLoginStatus(INITIAL_HEADLESS_LOGIN_STATE, {
      active: true,
      instructions,
      outcome: null
    })
    expect(joined.next.startedInSession).toBe(true)
    const failed = applyLoginStatus(joined.next, {
      active: false,
      instructions: null,
      outcome: { status: 'failed', reason: 'User denied' }
    })
    expect(failed.completedInSession).toBe(false)
    expect(failed.next.errorText).toBe('User denied')
    expect(failed.next.startedInSession).toBe(false)
  })
})

describe('SecretDialog & TokensTable helpers', () => {
  test('builds copyable API base URL and curl quick-test snippet', () => {
    const base = buildApiBaseUrl('https://rialto.example.ts.net/')
    expect(base).toBe('https://rialto.example.ts.net/v1')
    const curl = buildCurlSnippet(base, 'rlt_secret_123')
    expect(curl).toContain('curl https://rialto.example.ts.net/v1/models')
    expect(curl).toContain('Authorization: Bearer rlt_secret_123')
  })

  test('summarizes allowed models concisely', () => {
    expect(modelSummary({ restrictModels: false, allowedModels: [] })).toBe('All enabled models')
    expect(modelSummary({ restrictModels: true, allowedModels: [] })).toBe('None')
    expect(modelSummary({ restrictModels: true, allowedModels: ['sonnet', 'opus', 'haiku'] })).toBe('sonnet, opus +1')
  })
})

describe('CSS WCAG AA contrast & dead-CSS cleanup', () => {
  const indexCss = readFileSync('src/index.css', 'utf8')
  const mockCss = readFileSync('mocks/_shared/mock.css', 'utf8')

  test('meets WCAG AA (>= 4.5:1) for light destructive and dark muted chart text', () => {
    const root = extractBlock(indexCss, ':root')
    const dark = extractBlock(indexCss, '.dark')

    const lightBg = parseOklchToken(root, '--background')
    const lightDestructive = parseOklchToken(root, '--destructive')
    const lightMutedFg = parseOklchToken(root, '--muted-foreground')
    const lightMutedBg = parseOklchToken(root, '--muted')

    expect(contrastRatio(lightDestructive, lightBg)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(lightMutedFg, lightMutedBg)).toBeGreaterThanOrEqual(4.5)

    const darkBg = parseOklchToken(dark, '--background')
    const darkCard = parseOklchToken(dark, '--card')
    const darkMutedFg = parseOklchToken(dark, '--muted-foreground')

    expect(contrastRatio(darkMutedFg, darkBg)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(darkMutedFg, darkCard)).toBeGreaterThanOrEqual(4.5)
  })

  test('keeps src/index.css and mocks/_shared/mock.css tokens in sync and removes dead Monaco CSS', () => {
    expect(extractBlock(indexCss, ':root')).toBe(extractBlock(mockCss, ':root'))
    expect(extractBlock(indexCss, '.dark')).toBe(extractBlock(mockCss, '.dark'))
    expect(indexCss).not.toContain('monaco-editor')
    expect(indexCss).not.toContain('debug-button-glyph')
  })
})
