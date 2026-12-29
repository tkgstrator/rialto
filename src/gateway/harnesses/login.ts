/**
 * Signing a CLI account in from the admin UI, on a machine with no browser.
 *
 * Claude Code has no headless flow, so its credential is made elsewhere
 * (`claude setup-token`) and pasted in. Codex and agy print a link: Codex
 * then waits for the browser, agy wants the resulting code back.
 */
import { randomUUID } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { encryptSecret } from '@/core/crypto'
import { GatewayError } from '@/core/ir'
import { getPrismaClient } from '@/db/client'
import dayjs from '@/lib/dayjs'
import { redactDetail } from './events'
import {
  accountDirFor,
  buildHarnessEnv,
  createWorkspace,
  ensureAccountDir,
  type HarnessProcess,
  startHarnessProcess
} from './runner'
import { type HarnessVendor, harnessVendorOf } from './types'

// ---------------------------------------------------------------- saving

export interface CredentialUpdate {
  authStatus: 'live' | 'unknown'
  /** Set for a Claude token, or cleared to null when switching to file credentials. */
  secretEnc?: string | null
}

export interface CredentialStore {
  save: (accountId: string, update: CredentialUpdate) => Promise<void>
}

const prismaCredentialStore: CredentialStore = {
  save: async (accountId, update) => {
    // authCheckedAt is what tells the account pool to forget that the
    // previous credential was refused.
    const data = { ...update, authError: null, authCheckedAt: dayjs().toDate() }
    const { count } = await getPrismaClient().account.updateMany({ where: { id: accountId }, data })
    if (count === 0) throw new GatewayError('not_found', 'No such account')
  }
}

const ClaudeTokenSchema = z.string().regex(/^sk-ant-oat\d+-[\w-]+$/)

/** The output of `claude setup-token`. */
export const saveClaudeToken = async (
  accountId: string,
  token: string,
  store: CredentialStore = prismaCredentialStore
): Promise<void> => {
  const parsed = ClaudeTokenSchema.safeParse(token.trim())
  if (!parsed.success) {
    throw new GatewayError('invalid_request', 'That is not a Claude Code token. Create one with `claude setup-token`.')
  }
  await store.save(accountId, { authStatus: 'unknown', secretEnc: encryptSecret(parsed.data) })
}

interface CredentialFileSpec {
  name: string
  schema: z.ZodType<Record<string, unknown>>
}

const CREDENTIAL_FILES: Record<HarnessVendor, CredentialFileSpec | null> = {
  claude_cli: {
    name: '.credentials.json',
    schema: z.looseObject({ claudeAiOauth: z.looseObject({ accessToken: z.string().nonempty() }) })
  },
  codex_cli: {
    name: 'auth.json',
    schema: z.union([
      z.looseObject({ tokens: z.looseObject({ access_token: z.string().nonempty() }) }),
      z.looseObject({ OPENAI_API_KEY: z.string().nonempty() })
    ])
  },
  agy_cli: null
}

const parseJsonContent = (content: string): unknown => {
  try {
    return JSON.parse(content)
  } catch {
    return undefined
  }
}

/** A `.credentials.json` or `auth.json` copied from a signed-in machine. */
export const saveCredentialFile = async (
  vendor: HarnessVendor,
  accountId: string,
  filename: string,
  content: string,
  store: CredentialStore = prismaCredentialStore
): Promise<void> => {
  const validVendor = harnessVendorOf(vendor)
  const spec = CREDENTIAL_FILES[validVendor]
  if (spec === null) {
    throw new GatewayError('invalid_request', `${validVendor} accounts sign in with headless login, not a file upload`)
  }
  if (filename.trim() !== spec.name) {
    throw new GatewayError('invalid_request', `Expected credential file ${spec.name} for ${validVendor}`)
  }
  const parsed = spec.schema.safeParse(parseJsonContent(content))
  if (!parsed.success) throw new GatewayError('invalid_request', `That is not the content of a ${spec.name} file`)
  const target = path.join(await ensureAccountDir(validVendor, accountId), spec.name)
  // Renamed into place: a CLI may be reading the old file right now.
  const draft = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(draft, JSON.stringify(parsed.data, null, 2), { mode: 0o600, flag: 'wx' })
    await rename(draft, target)
  } finally {
    await rm(draft, { force: true })
  }
  await store.save(
    accountId,
    validVendor === 'claude_cli' ? { authStatus: 'unknown', secretEnc: null } : { authStatus: 'unknown' }
  )
}

// ------------------------------------------------------------- signing in

export type HeadlessLoginVendor = Exclude<HarnessVendor, 'claude_cli'>

export interface LoginInstructions {
  url: string
  /** Codex: to be typed in at `url`. */
  userCode?: string
  /** agy: whether `submitLoginCode` has to be called with what `url` gives. */
  needsCode: boolean
}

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
const INSTRUCTIONS_TIMEOUT_MS = 30_000
// Retained after exit so polling UIs can distinguish success from failure.
const LOGIN_RETENTION_MS = 5 * 60_000

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal colour codes is the point
const ANSI = /\u001b\[[0-9;]*m/g

/** Undefined until the output has everything the user needs. */
export const parseLoginOutput = (vendor: HeadlessLoginVendor, output: string): LoginInstructions | undefined => {
  const text = output.replace(ANSI, '')
  const url = /https:\/\/\S+/.exec(text)
  if (url === null) return undefined
  if (vendor === 'agy_cli') return { url: url[0], needsCode: true }
  const userCode = /^\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})\s*$/m.exec(text)
  return userCode === null ? undefined : { url: url[0], userCode: userCode[1], needsCode: false }
}

const readInstructions = (vendor: HeadlessLoginVendor, child: HarnessProcess): Promise<LoginInstructions> =>
  new Promise((resolve, reject) => {
    const fail = (): void => {
      child.terminate()
      reject(new GatewayError('upstream_error', 'The CLI did not offer a way to sign in.'))
    }
    const timer = setTimeout(fail, INSTRUCTIONS_TIMEOUT_MS)
    const read = async (): Promise<void> => {
      const lines: string[] = []
      // Read to the end, not just to the link: a full pipe would block it.
      for await (const line of child.lines()) {
        lines.push(line)
        const instructions = parseLoginOutput(vendor, lines.join('\n'))
        if (instructions === undefined) continue
        clearTimeout(timer)
        resolve(instructions)
      }
    }
    // Without instructions by now there will be none. Otherwise the promise
    // is settled already and this changes nothing.
    const finish = (): void => {
      clearTimeout(timer)
      fail()
    }
    read().then(finish, finish)
  })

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

  const start = async (): Promise<LoginSession> => {
    const accountDir = await ensureAccountDir(vendor, accountId)
    if (state.cancelled) {
      settled.resolve()
      throw new GatewayError('invalid_request', 'The sign-in was cancelled')
    }
    const workspace = await createWorkspace()
    if (state.cancelled) {
      await workspace.remove()
      settled.resolve()
      throw new GatewayError('invalid_request', 'The sign-in was cancelled')
    }
    const env = buildHarnessEnv(vendor, accountDir)
    const child = startHarnessProcess({
      vendor,
      args: LOGIN_ARGS[vendor],
      env,
      cwd: workspace.cwd,
      signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS)
    })
    state.child = child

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

/** Cancels any active login for `accountId` and deletes its isolated account directory. */
export const removeAccountDirectory = async (vendor: HarnessVendor, accountId: string): Promise<void> => {
  const validVendor = harnessVendorOf(vendor)
  const dir = accountDirFor(validVendor, accountId)
  const entry = sessions.get(accountId)
  if (entry !== undefined && entry.status === 'pending') {
    entry.cancel()
    await entry.settled
  }
  await rm(dir, { recursive: true, force: true })
}
