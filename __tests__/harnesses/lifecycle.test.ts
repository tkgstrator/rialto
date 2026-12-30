/** CLIs that are cancelled, crowded out, abandoned or shut down. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { deleteUnderLock, executeCliHarness, stopHarnessProcesses } from '@/gateway/harnesses'
import {
  cancelLoginSession,
  getLoginSession,
  removeAccountDirectory,
  startHeadlessLogin
} from '@/gateway/harnesses/login'
import { accountDirFor, acquireSlot, resetHarnessAdmission } from '@/gateway/harnesses/runner'
import { createShutdown } from '@/shutdown'
import { account, createGateway, route } from '../gateway/helpers'
import { CHAT, FINISH, scripted, text } from '../gateway/scripted'
import { CLAUDE_SUCCESS, CODEX_LOGIN_OUTPUT } from './fixtures'
import { chatRequest, createFakeClis, type FakeClis, printing, rejection, waitForCondition } from './helpers'

const fakes: { current: FakeClis | null } = { current: null }
const clis = (): FakeClis => {
  if (fakes.current === null) throw new Error('no fake CLIs')
  return fakes.current
}
beforeEach(() => {
  fakes.current = createFakeClis()
})
afterEach(async () => {
  await stopHarnessProcesses()
  resetHarnessAdmission()
  clis().remove()
})

const store = { save: async () => undefined }

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const workspaces = (): string[] => (existsSync('/tmp/rialto-cwd') ? readdirSync('/tmp/rialto-cwd') : [])
/** Not compared as a whole: an earlier test's may be on its way out still. */
const newSince = (before: string[]): string[] => workspaces().filter((name) => !before.includes(name))

/** A sign-in that saves its credential on the way out, a moment after SIGTERM. */
const SLOW_TO_LEAVE = [
  // First, or a signal sent as soon as the code is shown would end it at once.
  `trap 'sleep 0.3; mkdir -p "$CODEX_HOME"; echo secret > "$CODEX_HOME/auth.json"; exit 0' TERM`,
  `cat <<'FIXTURE'\n${CODEX_LOGIN_OUTPUT.join('\n')}\nFIXTURE`,
  'for i in $(seq 300); do sleep 0.05; done'
].join('\n')

describe('deleting an account whose sign-in is still ending', () => {
  test('waits for a sign-in that was cancelled just before', async () => {
    clis().install('codex', SLOW_TO_LEAVE)
    const session = await startHeadlessLogin('codex_cli', 'acct-late', store)
    // What the admin API does first. The status is no longer "pending" now.
    expect(cancelLoginSession('acct-late')).toBe(true)
    expect(getLoginSession('acct-late')?.status).toBe('cancelled')
    await removeAccountDirectory('codex_cli', 'acct-late')
    await session.outcome
    expect(existsSync(accountDirFor('codex_cli', 'acct-late'))).toBe(false)
  })

  test('a new sign-in waits for the cancelled one to let go of the directory', async () => {
    clis().install('codex', SLOW_TO_LEAVE)
    const first = await startHeadlessLogin('codex_cli', 'acct-again', store)
    const order: string[] = []
    const ended = first.outcome.then(() => order.push('first ended'))
    cancelLoginSession('acct-again')
    await startHeadlessLogin('codex_cli', 'acct-again', store)
    order.push('second started')
    await ended
    expect(order).toEqual(['first ended', 'second started'])
  })
})

test('a sign-in refused at the very start of its CLI leaves no workspace behind', async () => {
  await deleteUnderLock('acct-gone', { prepare: async () => undefined, remove: async () => undefined })
  const before = workspaces()
  expect(await rejection(startHeadlessLogin('codex_cli', 'acct-gone', store))).toMatchObject({
    code: 'service_unavailable'
  })
  expect(newSince(before)).toEqual([])
})

describe('a vendor whose slots are all taken', () => {
  test('is waited for once, not once per account or target', async () => {
    process.env.RIALTO_HARNESS_CONCURRENCY = '1'
    process.env.RIALTO_HARNESS_QUEUE_TIMEOUT_MS = '150'
    const release = await acquireSlot('claude_cli')
    const { post, logs, rows } = createGateway({
      accounts: [
        ...['c1', 'c2', 'c3'].map((id) => account(id, 'claude_cli', { secretEnc: null })),
        account('api', 'openai')
      ],
      routes: [
        route('gpt', [
          { vendor: 'claude_cli', upstreamModel: 'opus' },
          { vendor: 'claude_cli', upstreamModel: 'sonnet' },
          { vendor: 'openai', upstreamModel: 'm' }
        ])
      ],
      deps: { cliExecutor: executeCliHarness, chatExecutor: scripted({ api: [text('ok'), FINISH] }) }
    })
    const startedAt = performance.now()
    const body = await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
    const elapsedMs = performance.now() - startedAt
    release()
    expect(body).toContain('"ok"')
    expect(elapsedMs).toBeGreaterThanOrEqual(140)
    // Each further wait would add 150: three accounts, twice, make 900.
    expect(elapsedMs).toBeLessThan(600)
    expect(logs[0]).toMatchObject({ accountId: 'api', failoverCount: 1, status: 200 })
    for (const id of ['c1', 'c2', 'c3']) expect(rows.get(id)?.cooldownUntil).toBeNull()
  })
})

describe('a client that leaves the queue', () => {
  test.each([false, true])('was never served, so it pays nothing (stream: %p)', async (stream) => {
    process.env.RIALTO_HARNESS_CONCURRENCY = '1'
    process.env.RIALTO_HARNESS_QUEUE_TIMEOUT_MS = '5000'
    clis().install('claude', `touch "$CLAUDE_CONFIG_DIR/started"\n${printing(CLAUDE_SUCCESS)}`)
    const release = await acquireSlot('claude_cli')
    const { app, logs, recorded, rows } = createGateway({
      accounts: [account('one', 'claude_cli', { secretEnc: null })],
      routes: [route('gpt', [{ vendor: 'claude_cli', upstreamModel: 'opus' }], { inputPer1M: 3, outputPer1M: 15 })],
      deps: { cliExecutor: executeCliHarness }
    })
    const client = new AbortController()
    const pending = app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...CHAT, stream }),
      signal: client.signal
    })
    // Made just before it joins the queue.
    await waitForCondition(() => existsSync(accountDirFor('claude_cli', 'one')), 'the request to arrive')
    await Bun.sleep(20)
    client.abort()
    await pending
    release()
    // Its place is free again, and nobody takes it on its behalf.
    const next = await acquireSlot('claude_cli', undefined, 500)
    next()
    expect(existsSync(path.join(accountDirFor('claude_cli', 'one'), 'started'))).toBe(false)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ accountId: 'one', status: 499, errorCode: null })
    expect(logs[0]).toMatchObject({ inputTokens: 0, outputTokens: 0, costUsd: 0 })
    expect(recorded.reduce((sum, { tokens }) => sum + tokens, 0)).toBe(0)
    expect(rows.get('one')?.cooldownUntil).toBeNull()
  })
})

const pidFile = (): string => path.join(accountDirFor('claude_cli', 'one'), 'pid')
const readPid = (): number => Number(readFileSync(pidFile(), 'utf8'))

test('a client that leaves without reading frees the CLI’s slot at once', async () => {
  process.env.RIALTO_HARNESS_CONCURRENCY = '1'
  clis().install(
    'claude',
    `echo $$ > "$CLAUDE_CONFIG_DIR/pid"\n${printing(CLAUDE_SUCCESS.slice(0, 11), 'exec sleep 60')}`
  )
  const { post, logs } = createGateway({
    accounts: [account('one', 'claude_cli', { secretEnc: null })],
    routes: [route('gpt', [{ vendor: 'claude_cli', upstreamModel: 'opus' }])],
    deps: { cliExecutor: executeCliHarness }
  })
  const response = await post('/v1/chat/completions', { ...CHAT, stream: true })
  await response.body?.cancel()
  const release = await acquireSlot('claude_cli', undefined, 2_000)
  release()
  expect(isAlive(readPid())).toBe(false)
  expect(logs).toHaveLength(1)
  expect(logs[0]).toMatchObject({ status: 499 })
})

test('stopHarnessProcesses ends chats and sign-ins, even ones that ignore SIGTERM', async () => {
  clis().install('codex', SLOW_TO_LEAVE)
  clis().install('claude', `trap '' TERM; echo $$ > "$CLAUDE_CONFIG_DIR/pid"; for i in $(seq 300); do sleep 0.05; done`)
  const login = await startHeadlessLogin('codex_cli', 'acct-stop', store)
  const { post } = createGateway({
    accounts: [account('one', 'claude_cli', { secretEnc: null })],
    routes: [route('gpt', [{ vendor: 'claude_cli', upstreamModel: 'opus' }])],
    deps: { cliExecutor: executeCliHarness }
  })
  const chat = post('/v1/chat/completions', CHAT)
  await waitForCondition(() => existsSync(pidFile()) && readPid() > 0, 'the CLI to start')
  await stopHarnessProcesses()
  expect(isAlive(readPid())).toBe(false)
  await login.outcome
  expect((await chat).status).toBeGreaterThanOrEqual(500)
  // Nothing left to stop.
  writeFileSync(path.join(clis().dataDir, 'done'), '')
  await stopHarnessProcesses()
}, 10_000)

describe('once the server is stopping, no CLI is started', () => {
  const REFUSED = { code: 'service_unavailable', message: 'The server is shutting down.' }
  const COUNTED = `echo $$ >> "$CODEX_HOME/spawns"\n${SLOW_TO_LEAVE}`
  const spawnsOf = (id: string): number => {
    const file = path.join(accountDirFor('codex_cli', id), 'spawns')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0
  }
  /** What a promise came to, without waiting for longer than a CLI needs to start. */
  const outcomeOf = (work: Promise<unknown>): Promise<unknown> =>
    Promise.race([rejection(work).catch(() => 'started'), Bun.sleep(3_000).then(() => 'still waiting')])

  test('for a sign-in that is still being prepared', async () => {
    clis().install('codex', COUNTED)
    const before = workspaces()
    const login = startHeadlessLogin('codex_cli', 'acct-prepared', store)
    const outcome = outcomeOf(login)
    await stopHarnessProcesses()
    expect(await outcome).toMatchObject(REFUSED)
    expect(spawnsOf('acct-prepared')).toBe(0)
    expect(getLoginSession('acct-prepared')?.status).toBe('failed')
    expect(newSince(before)).toEqual([])
  })

  test('for a sign-in that waits for the one before it, and the shutdown completes', async () => {
    clis().install('codex', COUNTED)
    const before = workspaces()
    await startHeadlessLogin('codex_cli', 'acct-paused', store)
    cancelLoginSession('acct-paused')
    // Goes on when the first has left, which is what the shutdown waits for.
    const outcome = outcomeOf(startHeadlessLogin('codex_cli', 'acct-paused', store))
    const exits: number[] = []
    await createShutdown({
      server: { stop: async () => undefined },
      gate: { close: () => undefined, settle: async () => (await outcome) !== 'still waiting' },
      background: [],
      stopChildren: stopHarnessProcesses,
      writes: { flush: async () => true },
      disconnect: async () => undefined,
      flushLogs: async () => undefined,
      exit: (code) => exits.push(code),
      drainMs: 100
    })()
    expect(await outcome).toMatchObject(REFUSED)
    expect(exits).toEqual([0])
    expect(spawnsOf('acct-paused')).toBe(1)
    expect(newSince(before)).toEqual([])
  })

  test('for a chat that was waiting for a slot', async () => {
    process.env.RIALTO_HARNESS_CONCURRENCY = '1'
    clis().install('claude', `touch "$CLAUDE_CONFIG_DIR/started"\n${printing(CLAUDE_SUCCESS)}`)
    const release = await acquireSlot('claude_cli')
    const row = account('one', 'claude_cli', { secretEnc: null })
    const outcome = outcomeOf(
      Promise.resolve(executeCliHarness({ account: row, upstreamModel: 'opus', request: chatRequest() }))
    )
    await waitForCondition(() => existsSync(accountDirFor('claude_cli', 'one')), 'the request to arrive')
    await stopHarnessProcesses()
    release()
    expect(await outcome).toMatchObject(REFUSED)
    expect(existsSync(path.join(accountDirFor('claude_cli', 'one'), 'started'))).toBe(false)
    const next = await acquireSlot('claude_cli', undefined, 500)
    next()
  })
})
