/**
 * Signing a CLI account in from the admin UI, on a machine with no browser.
 *
 * Claude Code has no headless flow, so its credential is made elsewhere
 * (`claude setup-token`) and pasted in. Codex and agy print a link: Codex
 * then waits for the browser, agy wants the resulting code back.
 */
import { rm } from 'node:fs/promises'
import { GatewayError } from '@/core/ir'
import dayjs from '@/lib/dayjs'
import { endAccountUses } from './account-lock'
import { type CredentialStore, prismaCredentialStore } from './credentials'
import { redactDetail } from './events'
import { type HeadlessLoginVendor, type LoginInstructions, readInstructions } from './login-output'
import {
  accountDirFor,
  assertAdmitting,
  buildHarnessEnv,
  createWorkspace,
  ensureAccountDir,
  type HarnessProcess,
  startHarnessProcess,
  type Workspace
} from './runner'
import { type HarnessVendor, harnessVendorOf } from './types'
import { assertVendorEnabled } from './vendor-gate'

export { type HeadlessLoginVendor, type LoginInstructions, parseLoginOutput } from './login-output'

export type LoginSessionStatus = 'pending' | 'succeeded' | 'failed' | 'cancelled'

export interface LoginSessionSnapshot {
  accountId: string
  vendor: HeadlessLoginVendor
  status: LoginSessionStatus
  instructions?: LoginInstructions
  error?: string
  startedAtMs: number
  completedAtMs?: number
}

export type LoginOutcome = { status: 'signed-in' } | { status: 'failed'; reason: string } | { status: 'cancelled' }

export interface LoginSession {
  accountId: string
  vendor: HeadlessLoginVendor
  instructions: LoginInstructions
  startedAtMs: number
  submitCode: (code: string) => void
  /** Settles when the CLI exits. Never rejects. */
  outcome: Promise<LoginOutcome>
  cancel: () => void
}

interface InternalLoginSession {
  accountId: string
  vendor: HeadlessLoginVendor
  status: LoginSessionStatus
  instructions?: LoginInstructions
  error?: string
  startedAtMs: number
  completedAtMs?: number
  ready: Promise<LoginSession>
  settled: Promise<void>
  submitCode?: (code: string) => void
  outcome?: Promise<LoginOutcome>
  cancel: () => void
  cleanupTimer?: ReturnType<typeof setTimeout>
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

const createDeferred = <T>(): Deferred<T> => {
  const callbacks: { resolve: (value: T) => void; reject: (reason?: unknown) => void } = {
    resolve: () => undefined,
    reject: () => undefined
  }
  const promise = new Promise<T>((resolve, reject) => {
    callbacks.resolve = resolve
    callbacks.reject = reject
  })
  return { promise, resolve: callbacks.resolve, reject: callbacks.reject }
}

const LOGIN_ARGS: Record<HeadlessLoginVendor, string[]> = {
  codex_cli: ['login', '--device-auth'],
  agy_cli: ['--no-server', 'login', '--no-browser']
}

// As long as Codex's device code is valid.
const LOGIN_TIMEOUT_MS = 15 * 60_000
// Retained after exit so polling UIs can distinguish success from failure.
const LOGIN_RETENTION_MS = 5 * 60_000

const sessions = new Map<string, InternalLoginSession>()

const snapshotOf = (entry: InternalLoginSession): LoginSessionSnapshot => ({
  accountId: entry.accountId,
  vendor: entry.vendor,
  status: entry.status,
  ...(entry.instructions === undefined ? {} : { instructions: { ...entry.instructions } }),
  ...(entry.error === undefined ? {} : { error: entry.error }),
  startedAtMs: entry.startedAtMs,
  ...(entry.completedAtMs === undefined ? {} : { completedAtMs: entry.completedAtMs })
})

export const getLoginSession = (accountId: string): LoginSessionSnapshot | null => {
  const entry = sessions.get(accountId)
  if (entry === undefined) return null
  if (entry.completedAtMs !== undefined && dayjs().valueOf() - entry.completedAtMs >= LOGIN_RETENTION_MS) {
    clearTimeout(entry.cleanupTimer)
    sessions.delete(accountId)
    return null
  }
  return snapshotOf(entry)
}

export const cancelLoginSession = (accountId: string): boolean => {
  const entry = sessions.get(accountId)
  if (entry === undefined || entry.status !== 'pending') return false
  entry.cancel()
  return true
}

const scheduleEviction = (accountId: string, entry: InternalLoginSession): void => {
  clearTimeout(entry.cleanupTimer)
  entry.cleanupTimer = setTimeout(() => {
    if (sessions.get(accountId) === entry) sessions.delete(accountId)
  }, LOGIN_RETENTION_MS)
  entry.cleanupTimer.unref()
}

const markFinished = (
  accountId: string,
  entry: InternalLoginSession,
  status: Exclude<LoginSessionStatus, 'pending'>,
  error?: string
): void => {
  if (entry.status !== 'pending') return
  entry.status = status
  entry.error = error
  entry.completedAtMs = dayjs().valueOf()
  scheduleEviction(accountId, entry)
}

interface LoginProcessContext {
  accountId: string
  entry: InternalLoginSession
  child: HarnessProcess
  removeWorkspace: () => Promise<void>
  store: CredentialStore
  isCancelled: () => boolean
  onSettled: () => void
}

const settleLoginProcess = async ({
  accountId,
  entry,
  child,
  removeWorkspace,
  store,
  isCancelled,
  onSettled
}: LoginProcessContext): Promise<LoginOutcome> => {
  const finishFailed = (message: string): LoginOutcome => {
    markFinished(accountId, entry, 'failed', message)
    return { status: 'failed', reason: message }
  }
  const finishCancelled = (): LoginOutcome => {
    markFinished(accountId, entry, 'cancelled')
    return { status: 'cancelled' }
  }
  try {
    const { exitCode, stderr } = await child.exited
    await removeWorkspace()
    if (isCancelled()) return finishCancelled()
    if (exitCode !== 0) {
      const reason = redactDetail(stderr)
      return finishFailed(reason.length === 0 ? 'The sign-in was not completed' : reason)
    }
    await store.save(accountId, { authStatus: 'live' })
    markFinished(accountId, entry, 'succeeded')
    return { status: 'signed-in' }
  } catch (error: unknown) {
    await removeWorkspace()
    if (isCancelled()) return finishCancelled()
    const message = error instanceof Error ? redactDetail(error.message) : 'The sign-in could not be saved'
    return finishFailed(message)
  } finally {
    onSettled()
  }
}

/**
 * Starts a headless CLI sign-in, or returns the in-flight session if one is
 * already pending for the same account and vendor.
 */
export const startHeadlessLogin = async (
  vendor: HeadlessLoginVendor,
  accountId: string,
  store: CredentialStore = prismaCredentialStore
): Promise<LoginSession> => {
  assertVendorEnabled(vendor)
  // Validate the account id synchronously before touching the session map.
  accountDirFor(vendor, accountId)

  const existing = sessions.get(accountId)
  if (existing !== undefined && existing.status === 'pending') {
    if (existing.vendor !== vendor) {
      throw new GatewayError('invalid_request', 'A sign-in for another vendor is already in progress for this account')
    }
    return existing.ready
  }
  if (existing !== undefined) {
    clearTimeout(existing.cleanupTimer)
    sessions.delete(accountId)
  }

  const startedAtMs = dayjs().valueOf()
  const ready = createDeferred<LoginSession>()
  const settled = createDeferred<void>()
  const state: { cancelled: boolean; child: HarnessProcess | undefined } = {
    cancelled: false,
    child: undefined
  }

  // Register synchronously before any await so concurrent callers cannot spawn a second CLI.
  const entry: InternalLoginSession = {
    accountId,
    vendor,
    status: 'pending',
    startedAtMs,
    ready: ready.promise,
    settled: settled.promise,
    cancel: () => {
      state.cancelled = true
      markFinished(accountId, entry, 'cancelled')
      state.child?.terminate()
    }
  }
  sessions.set(accountId, entry)

  const assertWanted = (): void => {
    if (state.cancelled) throw new GatewayError('invalid_request', 'The sign-in was cancelled')
    assertAdmitting()
  }

  const startChild = async (accountDir: string, { cwd, remove }: Workspace): Promise<HarnessProcess> => {
    try {
      const env = buildHarnessEnv(vendor, accountDir)
      const signal = AbortSignal.timeout(LOGIN_TIMEOUT_MS)
      // Last, as either may have changed during any of the awaits so far.
      assertWanted()
      const child = startHarnessProcess({ vendor, accountId, args: LOGIN_ARGS[vendor], env, cwd, signal })
      // At once, so that there is no moment in which a cancel would miss it.
      state.child = child
      return child
    } catch (error) {
      // Without a process there is no exit to clean up after.
      await remove()
      throw error
    }
  }

  // What it throws before there is a child is settled where it is called.
  const start = async (): Promise<LoginSession> => {
    // A cancelled CLI takes a moment to end, and uses the same directory.
    await existing?.settled
    const accountDir = await ensureAccountDir(vendor, accountId)
    assertWanted()
    const workspace = await createWorkspace()
    const child = await startChild(accountDir, workspace)

    const outcome = settleLoginProcess({
      accountId,
      entry,
      child,
      removeWorkspace: workspace.remove,
      store,
      isCancelled: () => state.cancelled,
      onSettled: settled.resolve
    })
    entry.outcome = outcome

    try {
      const instructions = await readInstructions(vendor, child)
      if (state.cancelled) {
        child.terminate()
        throw new GatewayError('invalid_request', 'The sign-in was cancelled')
      }
      const submitCode = (code: string): void => {
        child.write(`${code.trim()}\n`)
      }
      entry.instructions = instructions
      entry.submitCode = submitCode
      return {
        accountId,
        vendor,
        instructions,
        startedAtMs,
        submitCode,
        outcome,
        cancel: entry.cancel
      }
    } catch (error) {
      child.terminate()
      if (!state.cancelled) {
        const message = error instanceof Error ? redactDetail(error.message) : 'The CLI did not offer a way to sign in.'
        markFinished(accountId, entry, 'failed', message)
      }
      throw error
    }
  }

  start().then(ready.resolve, (error: unknown) => {
    if (state.child === undefined) {
      if (!state.cancelled) {
        const message = error instanceof Error ? redactDetail(error.message) : 'The sign-in could not be started'
        markFinished(accountId, entry, 'failed', message)
      }
      settled.resolve()
    }
    ready.reject(error)
  })

  return ready.promise
}

/** Hands agy the code, or the whole callback URL, that the browser ended on. */
export const submitLoginCode = async (accountId: string, code: string): Promise<LoginOutcome> => {
  const entry = sessions.get(accountId)
  if (
    entry === undefined ||
    entry.status !== 'pending' ||
    entry.instructions === undefined ||
    entry.submitCode === undefined ||
    entry.outcome === undefined
  ) {
    throw new GatewayError('not_found', 'No sign-in is under way for this account')
  }
  if (!entry.instructions.needsCode) {
    throw new GatewayError('invalid_request', 'This sign-in is completed in the browser and takes no code')
  }
  // More than one line would answer prompts the user never saw.
  if (!/^\S+$/.test(code.trim())) throw new GatewayError('invalid_request', 'That is not an authorization code')
  entry.submitCode(code)
  return entry.outcome
}

/**
 * Cancels the account's sign-in and waits until its CLI has let go of the
 * directory. Whatever the status: a cancelled CLI is still running until it
 * has exited, and may write its credential on the way out.
 */
export const endLoginSession = async (accountId: string): Promise<void> => {
  cancelLoginSession(accountId)
  await sessions.get(accountId)?.settled
}

/**
 * Ends every CLI that uses the account, sign-ins included, and deletes its
 * isolated directory. Rejects when that fails: what stays behind is a live
 * credential.
 */
export const removeAccountDirectory = async (vendor: HarnessVendor, accountId: string): Promise<void> => {
  const validVendor = harnessVendorOf(vendor)
  const dir = accountDirFor(validVendor, accountId)
  const entry = sessions.get(accountId)
  if (entry !== undefined) {
    await endLoginSession(accountId)
    clearTimeout(entry.cleanupTimer)
    if (sessions.get(accountId) === entry) sessions.delete(accountId)
  }
  await endAccountUses(accountId)
  await rm(dir, { recursive: true, force: true })
}
