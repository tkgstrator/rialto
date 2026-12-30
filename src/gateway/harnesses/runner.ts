/**
 * Runs a CLI as a child process: isolated per account, bounded in number
 * and in time, and never outliving its request.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { decryptSecret } from '@/core/crypto'
import { HOME_DIR, readEnv } from '@/core/env'
import { GatewayError, NotDispatchedError, QueueSaturatedError } from '@/core/ir'
import { assertAccountUsable, trackAccountUse } from './account-lock'
import { type HarnessAccount, type HarnessVendor, harnessVendorOf } from './types'
import { assertVendorEnabled } from './vendor-gate'

const CWD_ROOT = '/tmp/rialto-cwd'
const KILL_GRACE_MS = 3_000
/** How long a CLI that has answered may take to save its state and exit. */
const EXIT_GRACE_MS = 5_000
const MAX_STDERR_CHARS = 8_192
const DEFAULT_CONCURRENCY = 4
const DEFAULT_QUEUE_TIMEOUT_MS = 10_000

const CLIS: Record<HarnessVendor, { binary: string; configEnv: string }> = {
  claude_cli: { binary: 'claude', configEnv: 'CLAUDE_CONFIG_DIR' },
  codex_cli: { binary: 'codex', configEnv: 'CODEX_HOME' },
  // agy keeps everything under ~/.gemini and has no variable to move it.
  agy_cli: { binary: 'agy', configEnv: 'HOME' }
}

// ------------------------------------------------------------- isolation

const AccountIdSchema = z.string().regex(/^[\w-]{1,128}$/)

export const accountDirFor = (vendor: HarnessVendor, accountId: string): string => {
  // The id becomes a path segment.
  if (!AccountIdSchema.safeParse(accountId).success) {
    throw new GatewayError('invalid_request', 'The account id is not usable as a directory name')
  }
  const configured = readEnv('RIALTO_DATA_DIR')
  const baseDir = path.resolve(configured === undefined ? HOME_DIR : configured, 'accounts', vendor)
  const targetDir = path.resolve(baseDir, accountId)
  const rel = path.relative(baseDir, targetDir)
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new GatewayError('invalid_request', 'The account id is not usable as a directory name')
  }
  return targetDir
}

/** Codex refuses to start when CODEX_HOME does not exist. */
export const ensureAccountDir = async (vendor: HarnessVendor, accountId: string): Promise<string> => {
  const dir = accountDirFor(vendor, accountId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // mkdir leaves the mode of an existing directory alone.
  await chmod(dir, 0o700)
  return dir
}

/**
 * Everything the child gets to see. Built up from nothing rather than
 * filtered down from process.env, which holds DATABASE_URL and the master
 * key: a variable added there later must not reach a CLI by default.
 */
export const buildHarnessEnv = (
  vendor: HarnessVendor,
  configDir: string,
  claudeOauthToken?: string
): Record<string, string> => {
  const inherited = (name: string, fallback: string): string => {
    const value = readEnv(name)
    return value === undefined ? fallback : value
  }
  return {
    PATH: inherited('PATH', '/usr/local/bin:/usr/bin:/bin'),
    LANG: inherited('LANG', 'C.UTF-8'),
    TMPDIR: inherited('TMPDIR', tmpdir()),
    TERM: 'dumb',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    DISABLE_AUTOUPDATER: '1',
    [CLIS[vendor].configEnv]: configDir,
    ...(vendor === 'claude_cli' && claudeOauthToken !== undefined ? { CLAUDE_CODE_OAUTH_TOKEN: claudeOauthToken } : {})
  }
}

/** Only Claude Code takes its credential from Rialto; the others keep files. */
const claudeTokenOf = (account: HarnessAccount): string | undefined => {
  if (account.vendor !== 'claude_cli' || account.secretEnc === null) return undefined
  try {
    return decryptSecret(account.secretEnc).trim()
  } catch (cause) {
    throw new GatewayError('upstream_auth_failed', 'The upstream account needs a new sign-in.', { cause })
  }
}

export const prepareAccount = async (
  account: HarnessAccount
): Promise<{ accountDir: string; env: Record<string, string> }> => {
  const vendor = harnessVendorOf(account.vendor)
  assertVendorEnabled(vendor)
  assertAccountUsable(account.id)
  const created = ensureAccountDir(vendor, account.id)
  trackAccountUse(account.id, { stop: () => undefined, ended: created.catch(() => undefined) })
  const accountDir = await created
  return { accountDir, env: buildHarnessEnv(vendor, accountDir, claudeTokenOf(account)) }
}

export interface Workspace {
  cwd: string
  systemPromptFile?: string
  remove: () => Promise<void>
}

/** An empty directory to run in, so there are no project files to pick up. */
export const createWorkspace = async (systemPrompt?: string): Promise<Workspace> => {
  const cwd = path.join(CWD_ROOT, randomUUID())
  // Beside the directory, not in it: the directory stays empty.
  const promptFile = `${cwd}.system.md`
  const remove = async (): Promise<void> => {
    await Promise.all([rm(cwd, { recursive: true, force: true }), rm(promptFile, { force: true })])
  }
  await mkdir(cwd, { recursive: true, mode: 0o700 })
  if (systemPrompt === undefined) return { cwd, remove }
  try {
    await writeFile(promptFile, systemPrompt, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    await remove()
    throw error
  }
  return { cwd, systemPromptFile: promptFile, remove }
}

// ----------------------------------------------------------- concurrency

const ConcurrencySchema = z.coerce.number().int().positive().catch(DEFAULT_CONCURRENCY)
const QueueTimeoutSchema = z.coerce.number().int().positive().catch(DEFAULT_QUEUE_TIMEOUT_MS)

const concurrencyLimit = (): number => {
  const parsed = ConcurrencySchema.safeParse(readEnv('RIALTO_HARNESS_CONCURRENCY'))
  return parsed.success ? parsed.data : DEFAULT_CONCURRENCY
}

export const queueTimeoutMs = (): number => {
  const parsed = QueueTimeoutSchema.safeParse(readEnv('RIALTO_HARNESS_QUEUE_TIMEOUT_MS'))
  return parsed.success ? parsed.data : DEFAULT_QUEUE_TIMEOUT_MS
}

interface Slots {
  active: number
  waiting: Set<() => void>
}

const slotsByVendor = new Map<HarnessVendor, Slots>()

const slotsOf = (vendor: HarnessVendor): Slots => {
  const existing = slotsByVendor.get(vendor)
  if (existing !== undefined) return existing
  const created: Slots = { active: 0, waiting: new Set() }
  slotsByVendor.set(vendor, created)
  return created
}

const releaserOf = (slots: Slots): (() => void) => {
  const state = { released: false }
  return () => {
    if (state.released) return
    state.released = true
    const [next] = slots.waiting
    // Handed over directly, so `active` does not change.
    if (next === undefined) slots.active -= 1
    else next()
  }
}

/** Waits for one of the vendor's slots. Call the result to give it back. */
export const acquireSlot = async (
  vendor: HarnessVendor,
  signal?: AbortSignal,
  waitTimeoutMs: number = queueTimeoutMs()
): Promise<() => void> => {
  if (signal?.aborted === true) throw new NotDispatchedError()
  const slots = slotsOf(vendor)
  if (slots.active < concurrencyLimit()) {
    slots.active += 1
    return releaserOf(slots)
  }
  return new Promise((resolve, reject) => {
    const leave = (): void => {
      slots.waiting.delete(grant)
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const grant = (): void => {
      leave()
      resolve(releaserOf(slots))
    }
    const onAbort = (): void => {
      leave()
      reject(new NotDispatchedError())
    }
    const onTimeout = (): void => {
      leave()
      reject(new QueueSaturatedError())
    }
    const timer = setTimeout(onTimeout, waitTimeoutMs)
    slots.waiting.add(grant)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ------------------------------------------------------------- processes

export interface HarnessExit {
  /** Null when killed by a signal, or never started. */
  exitCode: number | null
  /** The last few KB. Unredacted: do not show or store it as is. */
  stderr: string
  startError?: Error
}

export interface HarnessProcess {
  /** stdout, line by line. Can be read once. */
  lines: () => AsyncGenerator<string, void, void>
  write: (text: string) => void
  /** SIGTERM, then SIGKILL three seconds later if that was ignored. */
  terminate: () => void
  /** For after the answer: lets the CLI finish by itself, within limits. */
  letExit: () => void
  exited: Promise<HarnessExit>
}

export interface HarnessProcessOptions {
  vendor: HarnessVendor
  /** Whose directory it uses, so that deleting the account ends it. */
  accountId?: string
  args: string[]
  env: Record<string, string>
  cwd: string
  signal: AbortSignal
  /** Written and closed. Leave out to keep stdin open for `write`. */
  stdin?: string
}

/** The whole process group: `codex` and `agy` can be wrappers. */
const killGroup = (child: ChildProcessWithoutNullStreams, signal: 'SIGTERM' | 'SIGKILL'): void => {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    // Already gone.
  }
}

// Not node:readline, which also breaks lines at U+2028 and U+2029: both can
// stand unescaped inside a JSON string.
const readLines = async function* (child: ChildProcessWithoutNullStreams): AsyncGenerator<string, void, void> {
  const pending: string[] = []
  // Keeps the pipe open after the reader stops, so that a CLI still writing
  // is not killed by SIGPIPE while it saves a refreshed token.
  const chunks = child.stdout.iterator({ destroyOnReturn: false })
  for await (const chunk of chunks) {
    const [head, ...rest] = String(chunk).split('\n')
    pending.push(head)
    if (rest.length === 0) continue
    yield pending.splice(0).join('')
    yield* rest.slice(0, -1)
    pending.push(...rest.slice(-1))
  }
  const last = pending.join('')
  if (last.length > 0) yield last
}

// Each leads a process group of its own, so none ends with the server.
const running = new Set<HarnessProcess>()

const admission = { closed: false }

/** Call with no await between it and the start of a CLI. */
export const assertAdmitting = (): void => {
  if (admission.closed) throw new GatewayError('service_unavailable', 'The server is shutting down.')
}

/** For tests, which stop the CLIs more than once in one process. */
export const resetHarnessAdmission = (): void => {
  admission.closed = false
}

/** Ends every CLI, sign-ins included, for good. For when the server stops. */
export const stopHarnessProcesses = async (): Promise<void> => {
  // Before looking at what runs: a CLI started after that would be missed,
  // and outlive the server.
  admission.closed = true
  const processes = [...running]
  for (const { terminate } of processes) terminate()
  await Promise.all(processes.map(({ exited }) => exited))
}

export const startHarnessProcess = (options: HarnessProcessOptions): HarnessProcess => {
  const { vendor, accountId, args, env, cwd, signal, stdin } = options
  // Here as well, because every CLI there is starts on the line below.
  assertVendorEnabled(vendor)
  if (accountId !== undefined) assertAccountUsable(accountId)
  assertAdmitting()
  const child = spawn(CLIS[vendor].binary, args, { cwd, env, stdio: 'pipe', detached: true })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  const state: { stderr: string; done: boolean; timers: ReturnType<typeof setTimeout>[] } = {
    stderr: '',
    done: false,
    timers: []
  }
  child.stderr.on('data', (chunk) => {
    state.stderr = `${state.stderr}${chunk}`.slice(-MAX_STDERR_CHARS)
  })
  // A CLI that refuses early exits without reading its prompt (EPIPE). The
  // exit says why, so there is nothing to add here.
  child.stdin.on('error', () => undefined)
  if (stdin !== undefined) child.stdin.end(stdin)

  const terminate = (): void => {
    if (state.done) return
    killGroup(child, 'SIGTERM')
    state.timers.push(setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS))
  }

  const exited = new Promise<HarnessExit>((resolve) => {
    const finish = (exit: Omit<HarnessExit, 'stderr'>): void => {
      if (state.done) return
      state.done = true
      for (const timer of state.timers) clearTimeout(timer)
      signal.removeEventListener('abort', terminate)
      // Whatever the CLI left running would keep stdout open.
      killGroup(child, 'SIGKILL')
      // stderr can still hold the reason for the exit.
      setImmediate(() => resolve({ ...exit, stderr: state.stderr }))
    }
    // 'exit', not 'close': 'close' waits for a reader that may be gone.
    child.on('exit', (exitCode) => finish({ exitCode }))
    child.on('error', (startError) => finish({ exitCode: null, startError }))
  })

  if (signal.aborted) terminate()
  else signal.addEventListener('abort', terminate, { once: true })

  const harness: HarnessProcess = {
    lines: () => readLines(child),
    write: (text) => {
      child.stdin.write(text)
    },
    terminate,
    letExit: () => {
      if (state.done) return
      child.stdout.resume()
      state.timers.push(setTimeout(terminate, EXIT_GRACE_MS))
    },
    exited
  }
  running.add(harness)
  exited.then(() => running.delete(harness))
  if (accountId !== undefined) trackAccountUse(accountId, { stop: terminate, ended: exited })
  return harness
}

export interface HarnessCommandResult extends HarnessExit {
  stdout: string
}

/** Runs a short command, a status check for instance, to its end. */
export const runHarnessCommand = async (
  options: Omit<HarnessProcessOptions, 'cwd' | 'stdin'>
): Promise<HarnessCommandResult> => {
  const workspace = await createWorkspace()
  try {
    const child = startHarnessProcess({ ...options, cwd: workspace.cwd, stdin: '' })
    const lines: string[] = []
    try {
      for await (const line of child.lines()) lines.push(line)
    } catch {
      // A CLI that did not start has no stdout; `exited` has the reason.
    }
    return { ...(await child.exited), stdout: lines.join('\n') }
  } finally {
    await workspace.remove()
  }
}
