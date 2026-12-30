import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AccountQuotaSchema } from '@/core/account-pool'
import { type CredentialUpdate, saveClaudeToken, saveCredentialFile } from '@/gateway/harnesses/credentials'
import {
  cancelLoginSession,
  getLoginSession,
  parseLoginOutput,
  removeAccountDirectory,
  startHeadlessLogin,
  submitLoginCode
} from '@/gateway/harnesses/login'
import {
  type AccountProbe,
  type ProbeStore,
  parseAgyUsage,
  probeAccountQuota,
  probeAccountWhere,
  shouldMarkInvalid,
  startQuotaCollector
} from '@/gateway/harnesses/quota'
import { accountDirFor } from '@/gateway/harnesses/runner'
import type { HarnessAccount } from '@/gateway/harnesses/types'
import dayjs from '@/lib/dayjs'
import { sk } from '../synthetic-secrets'
import { AGY_USAGE, CODEX_LOGIN_OUTPUT } from './fixtures'
import {
  createFakeClis,
  type FakeClis,
  harnessAccount,
  rejection,
  touchAndWaitScript,
  waitForCondition,
  waitForMarkerScript
} from './helpers'

const fakes: { current: FakeClis | null } = { current: null }
const clis = (): FakeClis => {
  if (fakes.current === null) throw new Error('no fake CLIs')
  return fakes.current
}

beforeEach(() => {
  fakes.current = createFakeClis()
})
afterEach(() => {
  clis().remove()
})

const probeStore = (accounts: HarnessAccount[] = []) => {
  const saved: [string, AccountProbe, number][] = []
  const store: ProbeStore = {
    listAccounts: async () => accounts,
    save: async (id, probe, startedAtMs) => {
      saved.push([id, probe, startedAtMs])
    }
  }
  return { saved, store }
}

const credentialStore = () => {
  const saved: [string, CredentialUpdate][] = []
  return {
    saved,
    save: async (id: string, update: CredentialUpdate) => {
      saved.push([id, update])
    }
  }
}

const agyScript = (usage: string): string =>
  `case "$*" in *--status*) echo "Signed in as a@b.c";; *usage*) cat <<'FIXTURE'\n${usage}\nFIXTURE\n;; esac`

const markerPath = (name: string): string => path.join(clis().dataDir, name)
const installCodexDeviceScript = (markerName: string): string => {
  const release = markerPath(markerName)
  clis().install('codex', `cat <<'FIXTURE'\n${CODEX_LOGIN_OUTPUT.join('\n')}\nFIXTURE\n${waitForMarkerScript(release)}`)
  return release
}

describe('quota', () => {
  test('parses agy usage into the stored shape', () => {
    const quota = parseAgyUsage(JSON.stringify(AGY_USAGE))
    expect(quota).toEqual({
      windows: [
        { key: 'gemini-weekly', utilizationPct: 38.32, resetAt: '2027-01-03T15:54:36Z' },
        { key: 'gemini-5h', utilizationPct: 100, resetAt: '2026-12-29T15:06:12Z' },
        { key: '3p-5h', utilizationPct: 0, resetAt: null }
      ]
    })
    expect(AccountQuotaSchema.safeParse(quota).success).toBe(true)
    expect(parseAgyUsage('Error: Please sign in to view account usage.')).toBeNull()
    expect(parseAgyUsage('{"status":"ERROR"}')).toBeNull()
  })

  test('agy: a quota reading proves the sign-in', async () => {
    clis().install('agy', agyScript(JSON.stringify(AGY_USAGE)))
    const { saved, store } = probeStore()
    const probe = await probeAccountQuota(harnessAccount('agy_cli'), { store })
    expect(probe.auth).toEqual({ state: 'live' })
    expect(probe.quota?.windows).toHaveLength(3)
    expect(saved.map(([id, result]) => [id, result])).toEqual([['acct-1', probe]])
  })

  test('agy: signed out is invalid, a failing check is not', async () => {
    const { store } = probeStore()
    clis().install('agy', 'echo "Error: not signed in; run antigravity login to sign in" >&2; exit 1')
    expect((await probeAccountQuota(harnessAccount('agy_cli'), { store })).auth.state).toBe('invalid')
    clis().install('agy', 'echo "dial tcp: no such host" >&2; exit 1')
    expect((await probeAccountQuota(harnessAccount('agy_cli'), { store })).auth.state).toBe('unknown')
  })

  test('claude and codex: a stored credential is not called live', async () => {
    const { store } = probeStore()
    const authOf = async (vendor: 'claude_cli' | 'codex_cli') =>
      (await probeAccountQuota(harnessAccount(vendor), { store })).auth.state
    clis().install('claude', `cat <<'FIXTURE'\n${JSON.stringify({ loggedIn: true }, null, 2)}\nFIXTURE`)
    clis().install('codex', 'echo "Logged in using ChatGPT"')
    expect(await Promise.all([authOf('claude_cli'), authOf('codex_cli')])).toEqual(['present', 'present'])
    clis().install('claude', `echo '{"loggedIn": false}'; exit 1`)
    clis().install('codex', 'echo "Not logged in" >&2; exit 1')
    expect(await Promise.all([authOf('claude_cli'), authOf('codex_cli')])).toEqual(['invalid', 'invalid'])
  })

  test('a CLI that is missing says nothing about the account', async () => {
    const { store } = probeStore()
    expect((await probeAccountQuota(harnessAccount('codex_cli'), { store })).auth.state).toBe('unknown')
  })

  test('the collector repeats, survives a bad account, and stops for good', async () => {
    clis().install('codex', 'echo "Logged in using ChatGPT"')
    const { saved, store } = probeStore([harnessAccount('codex_cli', '../bad'), harnessAccount('codex_cli', 'good')])
    const scheduled = new Set<() => void>()
    const schedule = (fn: () => void): (() => void) => {
      scheduled.add(fn)
      return () => scheduled.delete(fn)
    }
    const collector = startQuotaCollector(25, store, schedule)
    try {
      await waitForCondition(() => scheduled.size === 1, 'first collector round scheduled')
      expect(saved).toHaveLength(1)
      const [nextRound] = scheduled
      scheduled.clear()
      nextRound?.()
      await waitForCondition(() => scheduled.size === 1, 'second collector round scheduled')
      expect(saved).toHaveLength(2)
    } finally {
      await collector.stop()
    }
    expect(scheduled.size).toBe(0)
    expect(saved).toHaveLength(2)
    expect(saved.every(([id]) => id === 'good')).toBe(true)
    await collector.stop()
    expect(scheduled.size).toBe(0)
    expect(saved).toHaveLength(2)
  })

  test('stopping interrupts a probe and does not save it', async () => {
    const startedMarker = markerPath('probe-started')
    clis().install('codex', touchAndWaitScript(startedMarker, markerPath('probe-never-released')))
    const { saved, store } = probeStore([harnessAccount('codex_cli')])
    const collector = startQuotaCollector(50, store)
    try {
      await waitForCondition(() => existsSync(startedMarker), 'probe process start')
    } finally {
      const startedAt = performance.now()
      await collector.stop()
      expect(performance.now() - startedAt).toBeLessThan(2_500)
    }
    expect(saved).toEqual([])
  })

  test('stale probe guard captures startedAtMs before probing and skips invalidation after a newer login', async () => {
    const startedMarker = markerPath('stale-probe-started')
    const releaseMarker = markerPath('stale-probe-release')
    clis().install('codex', `${touchAndWaitScript(startedMarker, releaseMarker)}\necho "Not logged in" >&2\nexit 1`)
    const state: { authCheckedAt: Date | null; markedInvalid: boolean } = {
      authCheckedAt: null,
      markedInvalid: false
    }
    const store: ProbeStore = {
      listAccounts: async () => [],
      save: async (_id, probe, startedAtMs) => {
        if (probe.auth.state === 'invalid' && shouldMarkInvalid(state.authCheckedAt, startedAtMs)) {
          state.markedInvalid = true
        }
      }
    }
    const beforeMs = Date.now()
    const pending = probeAccountQuota(harnessAccount('codex_cli'), { store })
    await waitForCondition(() => existsSync(startedMarker), 'stale probe launch')
    state.authCheckedAt = dayjs(Math.max(Date.now(), beforeMs) + 5).toDate()
    writeFileSync(releaseMarker, 'go')
    expect((await pending).auth.state).toBe('invalid')
    expect(state.markedInvalid).toBe(false)

    const guardWhere = {
      id: 'acct-1',
      OR: [{ authCheckedAt: null }, { authCheckedAt: { lt: dayjs(beforeMs).toDate() } }]
    }
    expect(shouldMarkInvalid(null, beforeMs)).toBe(true)
    expect(shouldMarkInvalid(dayjs(beforeMs - 1_000).toDate(), beforeMs)).toBe(true)
    expect(shouldMarkInvalid(dayjs(beforeMs + 1).toDate(), beforeMs)).toBe(false)
    expect(probeAccountWhere('acct-1', { state: 'invalid', reason: 'not logged in' }, beforeMs)).toEqual(guardWhere)
    expect(probeAccountWhere('acct-1', { state: 'live' }, beforeMs)).toEqual(guardWhere)
    expect(probeAccountWhere('acct-1', { state: 'present' }, beforeMs)).toEqual({ id: 'acct-1' })
    expect(probeAccountWhere('acct-1', { state: 'unknown', reason: 'timeout' }, beforeMs)).toEqual({ id: 'acct-1' })
  })
})

describe('login', () => {
  test('reads the link and the code out of the coloured output', () => {
    expect(parseLoginOutput('codex_cli', CODEX_LOGIN_OUTPUT.join('\n'))).toEqual({
      url: 'https://auth.openai.com/codex/device',
      userCode: 'ABCD-EF234',
      needsCode: false
    })
    expect(parseLoginOutput('codex_cli', CODEX_LOGIN_OUTPUT.slice(0, 3).join('\n'))).toBeUndefined()
  })

  test('codex: shows the code, then retains succeeded outcome in getLoginSession', async () => {
    const releaseMarker = installCodexDeviceScript('codex-1-release')
    const store = credentialStore()
    expect(getLoginSession('acct-missing')).toBeNull()
    const session = await startHeadlessLogin('codex_cli', 'acct-codex-1', store)
    expect(session.instructions.userCode).toBe('ABCD-EF234')
    expect(getLoginSession('acct-codex-1')).toMatchObject({
      accountId: 'acct-codex-1',
      vendor: 'codex_cli',
      status: 'pending',
      instructions: { url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EF234', needsCode: false }
    })
    expect(await rejection(submitLoginCode('acct-codex-1', 'x'))).toMatchObject({ code: 'invalid_request' })
    writeFileSync(releaseMarker, 'done')
    expect(await session.outcome).toEqual({ status: 'signed-in' })
    expect(store.saved).toEqual([['acct-codex-1', { authStatus: 'live' }]])
    const retained = getLoginSession('acct-codex-1')
    expect(retained).toMatchObject({ accountId: 'acct-codex-1', vendor: 'codex_cli', status: 'succeeded' })
    expect(retained?.completedAtMs).toBeNumber()
    expect(retained).not.toHaveProperty('submitCode')
    expect(retained).not.toHaveProperty('cancel')
    expect(retained).not.toHaveProperty('outcome')
  })

  test('prevents duplicate CLI spawns on concurrent startHeadlessLogin calls', async () => {
    const startedMarker = markerPath('race-started')
    const printMarker = markerPath('race-print')
    const exitMarker = markerPath('race-exit')
    clis().install(
      'codex',
      [
        'echo $$ >> "$CODEX_HOME/spawns"',
        touchAndWaitScript(startedMarker, printMarker),
        `cat <<'FIXTURE'\n${CODEX_LOGIN_OUTPUT.join('\n')}\nFIXTURE`,
        waitForMarkerScript(exitMarker)
      ].join('\n')
    )
    const store = credentialStore()
    const firstPromise = startHeadlessLogin('codex_cli', 'acct-race', store)
    const secondPromise = startHeadlessLogin('codex_cli', 'acct-race', store)
    await waitForCondition(() => existsSync(startedMarker), 'race CLI launch')
    writeFileSync(printMarker, 'go')
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first).toBe(second)
    writeFileSync(exitMarker, 'done')
    expect(await first.outcome).toEqual({ status: 'signed-in' })
    const spawns = readFileSync(path.join(accountDirFor('codex_cli', 'acct-race'), 'spawns'), 'utf8')
      .trim()
      .split('\n')
    expect(spawns).toHaveLength(1)
  })

  test('agy: takes the code back, retains failed outcome, and allows retry', async () => {
    clis().install(
      'agy',
      'echo "  https://accounts.google.com/o/oauth2/auth?state=1"; printf "Paste the code: "; read code; [ "$code" = good ] || { echo "Error: token exchange failed" >&2; exit 1; }'
    )
    const store = credentialStore()
    await startHeadlessLogin('agy_cli', 'acct-agy-1', store)
    expect(await rejection(submitLoginCode('acct-agy-1', 'a\nb'))).toMatchObject({ code: 'invalid_request' })
    expect(await submitLoginCode('acct-agy-1', 'bad')).toEqual({
      status: 'failed',
      reason: 'Error: token exchange failed'
    })
    expect(store.saved).toEqual([])
    const failedSnapshot = getLoginSession('acct-agy-1')
    expect(failedSnapshot).toMatchObject({
      accountId: 'acct-agy-1',
      vendor: 'agy_cli',
      status: 'failed',
      error: 'Error: token exchange failed'
    })
    expect(failedSnapshot?.completedAtMs).toBeNumber()
    expect(await rejection(submitLoginCode('acct-agy-1', 'good'))).toMatchObject({ code: 'not_found' })

    await startHeadlessLogin('agy_cli', 'acct-agy-1', store)
    expect(await submitLoginCode('acct-agy-1', ' good ')).toEqual({ status: 'signed-in' })
    expect(getLoginSession('acct-agy-1')).toMatchObject({ status: 'succeeded' })
  })

  test('cancelLoginSession cancels an active login and retains cancelled status', async () => {
    installCodexDeviceScript('cancel-never-released')
    const store = credentialStore()
    const session = await startHeadlessLogin('codex_cli', 'acct-cancel', store)
    expect(cancelLoginSession('acct-cancel')).toBe(true)
    expect(cancelLoginSession('acct-cancel')).toBe(false)
    expect(await session.outcome).toEqual({ status: 'cancelled' })
    expect(getLoginSession('acct-cancel')).toMatchObject({ status: 'cancelled' })
    expect(getLoginSession('acct-cancel')?.completedAtMs).toBeNumber()
  })

  test('rejects when the CLI exits without instructions', async () => {
    clis().install('codex', 'exit 1')
    expect(await rejection(startHeadlessLogin('codex_cli', 'acct-no-inst', credentialStore()))).toMatchObject({
      code: 'upstream_error'
    })
    expect(getLoginSession('acct-no-inst')).toMatchObject({ status: 'failed' })
  })

  test('saves a credential file only its owner can read', async () => {
    const store = credentialStore()
    const content = { tokens: { access_token: 'a', refresh_token: 'r' }, last_refresh: 'x' }
    await saveCredentialFile('codex_cli', 'acct-1', 'auth.json', JSON.stringify(content), store)
    const file = path.join(accountDirFor('codex_cli', 'acct-1'), 'auth.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(content)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(store.saved).toEqual([['acct-1', { authStatus: 'unknown' }]])
    expect(
      await rejection(
        saveCredentialFile('claude_cli', 'acct-1', '.credentials.json', JSON.stringify({ nope: 1 }), store)
      )
    ).toMatchObject({ code: 'invalid_request' })
    expect(
      await rejection(saveCredentialFile('codex_cli', 'acct-1', '../evil.json', JSON.stringify(content), store))
    ).toMatchObject({ code: 'invalid_request' })
    expect(existsSync(accountDirFor('claude_cli', 'acct-1'))).toBe(false)
  })

  test('clears secretEnc when saving a Claude CLI credential file', async () => {
    const store = credentialStore()
    const content = { claudeAiOauth: { accessToken: 'oauth-access-token', refreshToken: 'oauth-refresh-token' } }
    await saveCredentialFile('claude_cli', 'acct-claude-file', '.credentials.json', JSON.stringify(content), store)
    const file = path.join(accountDirFor('claude_cli', 'acct-claude-file'), '.credentials.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(content)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(store.saved).toEqual([['acct-claude-file', { authStatus: 'unknown', secretEnc: null }]])
  })

  test('removeAccountDirectory cancels active login, removes only the target dir, and rejects traversal IDs', async () => {
    const targetDir = accountDirFor('codex_cli', 'acct-remove')
    const siblingDir = accountDirFor('codex_cli', 'acct-keep')
    mkdirSync(targetDir, { recursive: true })
    mkdirSync(siblingDir, { recursive: true })
    writeFileSync(path.join(targetDir, 'auth.json'), '{}')
    writeFileSync(path.join(siblingDir, 'auth.json'), '{}')

    installCodexDeviceScript('remove-never-released')
    const session = await startHeadlessLogin('codex_cli', 'acct-remove', credentialStore())

    await removeAccountDirectory('codex_cli', 'acct-remove')
    expect(await session.outcome).toEqual({ status: 'cancelled' })
    expect(existsSync(targetDir)).toBe(false)
    expect(existsSync(path.join(siblingDir, 'auth.json'))).toBe(true)

    for (const badId of ['../acct-keep', '../../etc', 'a/b', '.', '..', '']) {
      expect(await rejection(removeAccountDirectory('codex_cli', badId))).toMatchObject({ code: 'invalid_request' })
    }
    expect(existsSync(path.join(siblingDir, 'auth.json'))).toBe(true)
  })

  test('stores a Claude token encrypted', async () => {
    const before = process.env.RIALTO_MASTER_KEY
    process.env.RIALTO_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
    const store = credentialStore()
    try {
      await saveClaudeToken('acct-1', ` ${sk('ant', 'oat01', 'abc_DEF')}\n`, store)
    } finally {
      if (before === undefined) delete process.env.RIALTO_MASTER_KEY
      else process.env.RIALTO_MASTER_KEY = before
    }
    expect(store.saved[0][1].secretEnc).toBeString()
    expect(JSON.stringify(store.saved)).not.toContain(sk('ant'))
    expect(await rejection(saveClaudeToken('acct-1', sk('ant', 'api03', 'x'), store))).toMatchObject({
      code: 'invalid_request'
    })
  })
})
