/**
 * Deleting an account, or replacing its credential, while something is about
 * to write into its directory.
 * With the real harness code, so what is checked is what is on disk.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { AccountRecord, AdminAccountStore } from '@/api/admin/accounts'
import { type AdminHarnessService, defaultAdminHarnessService } from '@/api/admin/harness-bridge'
import { executeCliHarness, saveCredentialFile, startHeadlessLogin, stopHarnessProcesses } from '@/gateway/harnesses'
import { accountDirFor, resetHarnessAdmission } from '@/gateway/harnesses/runner'
import { createServer } from '@/server'
import { account } from '../gateway/helpers'
import { CLAUDE_SUCCESS, CODEX_LOGIN_OUTPUT } from '../harnesses/fixtures'
import { chatRequest, createFakeClis, type FakeClis, printing, rejection, waitForCondition } from '../harnesses/helpers'

const state: { clis: FakeClis | null; adminToken: string | undefined } = { clis: null, adminToken: undefined }
const clis = (): FakeClis => {
  if (state.clis === null) throw new Error('no fake CLIs')
  return state.clis
}
beforeEach(() => {
  state.clis = createFakeClis()
  state.adminToken = process.env.RIALTO_ADMIN_TOKEN
  process.env.RIALTO_ADMIN_TOKEN = 'admin'
})
afterEach(async () => {
  await stopHarnessProcesses()
  resetHarnessAdmission()
  clis().remove()
  if (state.adminToken === undefined) delete process.env.RIALTO_ADMIN_TOKEN
  else process.env.RIALTO_ADMIN_TOKEN = state.adminToken
})

const createPause = () => {
  const pause = { isReached: false, resume: (): void => undefined }
  const resumed = new Promise<void>((resolve) => {
    pause.resume = resolve
  })
  const wait = async (): Promise<void> => {
    pause.isReached = true
    await resumed
  }
  return { pause, wait }
}

const credentials = { save: async () => undefined }

const setup = (vendor: 'codex_cli' | 'claude_cli', overrides: Partial<AdminHarnessService> = {}) => {
  // Deleted ids are remembered, so each test has its own.
  const id = randomUUID()
  const rows = new Map<string, AccountRecord>([[id, account(id, vendor, { secretEnc: null })]])
  /** Runs once, after the next lookup has read its row. */
  const afterFind: { hook: (() => Promise<void>) | null } = { hook: null }
  const store: AdminAccountStore = {
    list: async () => [...rows.values()],
    find: async (key) => {
      const row = rows.get(key)
      const { hook } = afterFind
      afterFind.hook = null
      if (hook !== null) await hook()
      return row === undefined ? null : row
    },
    findMany: async () => [],
    create: async () => Promise.reject(new Error('not used')),
    update: async (key, data) => {
      const row = rows.get(key)
      if (row === undefined) return null
      const next = { ...row, ...data }
      rows.set(key, next)
      return next
    },
    remove: async (key) => rows.delete(key)
  }
  const harnesses: AdminHarnessService = {
    ...defaultAdminHarnessService,
    saveCredentialFile: (...args) => saveCredentialFile(...args, credentials),
    startHeadlessLogin: (kind, accountId) => startHeadlessLogin(kind, accountId, credentials),
    ...overrides
  }
  const pool = { clearAccountCooldown: async () => undefined, evictAccount: () => undefined }
  const app = createServer({ admin: { accounts: store, harnesses, pool } })
  const call = async (method: string, action = '', body?: BodyInit): Promise<number> => {
    const headers = { authorization: 'Bearer admin', 'content-type': 'application/json' }
    return (await app.request(`/api/accounts/${id}${action}`, { method, headers, body })).status
  }
  return { id, rows, afterFind, call, dir: accountDirFor(vendor, id) }
}

/** Long enough for a deletion that waits for nobody to be over. */
const giveItTime = (work: Promise<unknown>): Promise<unknown> => Promise.race([work, Bun.sleep(150)])

const UPLOAD = JSON.stringify({ content: JSON.stringify({ tokens: { access_token: 'live-credential' } }) })
const expectNothingLeft = ({ id, rows, dir }: ReturnType<typeof setup>): void => {
  expect(rows.has(id)).toBe(false)
  expect(existsSync(dir)).toBe(false)
  expect(defaultAdminHarnessService.getLoginSession(id)).toBeNull()
}

describe('a credential upload', () => {
  test('whose body arrives after the account was deleted is refused', async () => {
    const context = setup('codex_cli')
    const { pause, wait } = createPause()
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        await wait()
        controller.enqueue(new TextEncoder().encode(UPLOAD))
        controller.close()
      }
    })
    const upload = context.call('POST', '/credentials', body)
    await waitForCondition(() => pause.isReached, 'the upload to begin')
    expect(await context.call('DELETE')).toBe(200)
    pause.resume()
    const status = await upload
    expectNothingLeft(context)
    expect(status).toBe(404)
  })

  test('that is being written is finished first, and then deleted with the rest', async () => {
    const { pause, wait } = createPause()
    const context = setup('codex_cli', {
      saveCredentialFile: async (...args) => {
        await wait()
        await saveCredentialFile(...args, credentials)
      }
    })
    const upload = context.call('POST', '/credentials', UPLOAD)
    await waitForCondition(() => pause.isReached, 'the upload to be written')
    const removal = context.call('DELETE')
    await giveItTime(removal)
    pause.resume()
    await upload
    expect(await removal).toBe(200)
    expectNothingLeft(context)
  })
})

describe('a credential upload during a sign-in', () => {
  const SAVE = `echo '{"tokens":{"access_token":"older-sign-in"}}' > "$CODEX_HOME/auth.json"`
  /** Completes once the browser part is done, and saves on the way out too. */
  const SIGN_IN = [
    `trap 'sleep 0.3; ${SAVE.replaceAll("'", `'\\''`)}; touch "$CODEX_HOME/left"; exit 0' TERM`,
    `cat <<'FIXTURE'\n${CODEX_LOGIN_OUTPUT.join('\n')}\nFIXTURE`,
    'until [ -f "$CODEX_HOME/approved" ]; do sleep 0.01; done',
    SAVE
  ].join('\n')

  const setupSignIn = async () => {
    clis().install('codex', SIGN_IN)
    const saved: string[] = []
    const store = { save: async () => void saved.push('signed in') }
    const context = setup('codex_cli', {
      startHeadlessLogin: (kind, accountId) => startHeadlessLogin(kind, accountId, store)
    })
    expect(await context.call('POST', '/login/start')).toBe(200)
    return { ...context, saved, statusOf: () => defaultAdminHarnessService.getLoginSession(context.id)?.status }
  }
  const readToken = (dir: string): unknown => JSON.parse(readFileSync(path.join(dir, 'auth.json'), 'utf8'))
  const UPLOADED = { tokens: { access_token: 'live-credential' } }

  test('ends the pending one first, so that completing it later changes nothing', async () => {
    const { call, dir, saved, statusOf } = await setupSignIn()
    expect(await call('POST', '/credentials', UPLOAD)).toBe(200)
    const hadLeft = existsSync(path.join(dir, 'left'))
    writeFileSync(path.join(dir, 'approved'), '')
    await waitForCondition(() => statusOf() !== 'pending', 'the sign-in to end')
    expect(readToken(dir)).toEqual(UPLOADED)
    expect(hadLeft).toBe(true)
    expect(statusOf()).toBe('cancelled')
    expect(saved).toEqual([])
  })

  test('waits for one that was cancelled but has not left yet', async () => {
    const { call, dir } = await setupSignIn()
    expect(await call('POST', '/login/cancel')).toBe(200)
    expect(await call('POST', '/credentials', UPLOAD)).toBe(200)
    await waitForCondition(() => existsSync(path.join(dir, 'left')), 'the CLI to leave')
    expect(readToken(dir)).toEqual(UPLOADED)
  })

  test.each([
    ['not JSON', { content: 'not json' }],
    ['an empty object', { content: '{}' }],
    ['the credential of another vendor', { content: '{"claudeAiOauth":{"accessToken":"live"}}' }],
    ['another file', { filename: 'config.toml', content: JSON.stringify(UPLOADED) }]
  ])('that is refused as %s leaves the sign-in alone', async (_, upload) => {
    const { call, dir, saved, statusOf } = await setupSignIn()
    expect(await call('POST', '/credentials', JSON.stringify(upload))).toBe(400)
    expect(statusOf()).toBe('pending')
    // Not merely unmarked: it can still be completed.
    writeFileSync(path.join(dir, 'approved'), '')
    await waitForCondition(() => statusOf() !== 'pending', 'the sign-in to end')
    expect(statusOf()).toBe('succeeded')
    expect(saved).toEqual(['signed in'])
  })
})

describe('a sign-in', () => {
  const WAITING = 'touch "$CODEX_HOME/started"; exec sleep 60'

  test('that has only looked its account up does not start', async () => {
    clis().install('codex', `cat <<'FIXTURE'\n${CODEX_LOGIN_OUTPUT.join('\n')}\nFIXTURE\n${WAITING}`)
    const context = setup('codex_cli')
    const { pause, wait } = createPause()
    context.afterFind.hook = wait
    const login = context.call('POST', '/login/start')
    await waitForCondition(() => pause.isReached, 'the lookup')
    const removal = context.call('DELETE')
    await giveItTime(removal)
    pause.resume()
    const status = await login
    expect(await removal).toBe(200)
    expectNothingLeft(context)
    expect(status).toBe(409)
  })

  test('that has not shown its code yet is ended, not waited for', async () => {
    clis().install('codex', WAITING)
    const context = setup('codex_cli')
    const login = context.call('POST', '/login/start')
    await waitForCondition(() => existsSync(path.join(context.dir, 'started')), 'the CLI to start')
    const startedAt = performance.now()
    expect(await context.call('DELETE')).toBe(200)
    expect(performance.now() - startedAt).toBeLessThan(2_500)
    expect(await login).toBeGreaterThanOrEqual(400)
    expectNothingLeft(context)
  })
})

describe('a chat', () => {
  test('that is running is ended before the directory goes', async () => {
    // Writes its state on the way out, as the CLIs do with refreshed tokens.
    clis().install(
      'claude',
      `trap 'sleep 0.3; mkdir -p "$CLAUDE_CONFIG_DIR"; echo secret > "$CLAUDE_CONFIG_DIR/.credentials.json"; exit 0' TERM
touch "$CLAUDE_CONFIG_DIR/started"
for i in $(seq 300); do sleep 0.05; done`
    )
    const context = setup('claude_cli')
    const [row] = context.rows.values()
    const chat = rejection(executeCliHarness({ account: row, upstreamModel: 'opus', request: chatRequest() }))
    await waitForCondition(() => existsSync(path.join(context.dir, 'started')), 'the CLI to start')
    expect(await context.call('DELETE')).toBe(200)
    expect(existsSync(context.dir)).toBe(false)
    expect(await chat).toBeInstanceOf(Error)
    expectNothingLeft(context)
  })

  test('that still holds the old row does not bring the directory back', async () => {
    clis().install('claude', printing(CLAUDE_SUCCESS))
    const context = setup('claude_cli')
    const [row] = context.rows.values()
    expect(await context.call('DELETE')).toBe(200)
    const input = { account: row, upstreamModel: 'opus', request: chatRequest() }
    const outcome = await Promise.resolve(executeCliHarness(input)).then(
      () => 'answered',
      (error: { code: string }) => error.code
    )
    expectNothingLeft(context)
    expect(outcome).toBe('service_unavailable')
    const vendorDir = path.dirname(context.dir)
    expect(existsSync(vendorDir) ? readdirSync(vendorDir) : []).toEqual([])
  })

  test('is served again when the deletion failed', async () => {
    clis().install('claude', printing(CLAUDE_SUCCESS))
    const context = setup('claude_cli', { removeAccountDirectory: () => Promise.reject(new Error('EACCES')) })
    const [row] = context.rows.values()
    expect(await context.call('DELETE')).toBe(500)
    expect(context.rows.get(context.id)?.enabled).toBe(false)
    const answer = await executeCliHarness({ account: row, upstreamModel: 'opus', request: chatRequest() })
    expect(answer).toMatchObject({ id: 'msg_1' })
  })
})
