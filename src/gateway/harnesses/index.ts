/**
 * Answers a chat request with a vendor's own CLI, signed in to one of the
 * operator's subscriptions.
 */
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { SharedV4Warning } from '@ai-sdk/provider'
import type { CanonicalChatRequest, CanonicalChatResponse, CanonicalStreamEvent } from '@/core/ir'
import { GatewayError, NotDispatchedError } from '@/core/ir'
import { pendingWrites } from '@/core/pending-writes'
import { CLI_VENDORS } from '@/core/vendors'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { agyAdapter } from './agy'
import { claudeAdapter } from './claude'
import { codexAdapter } from './codex'
import { harnessError } from './events'
import { serializePrompt } from './prompt'
import {
  acquireSlot,
  buildHarnessEnv,
  createWorkspace,
  type HarnessProcess,
  prepareAccount,
  queueTimeoutMs,
  runHarnessCommand,
  startHarnessProcess,
  type Workspace
} from './runner'
import {
  type HarnessAccount,
  type HarnessAdapter,
  type HarnessParser,
  type HarnessVendor,
  harnessVendorOf
} from './types'

export { assertNotClosing, deleteUnderLock, withAccountLock } from './account-lock'
export { assertCredentialFile, saveClaudeToken, saveCredentialFile } from './credentials'
export {
  cancelLoginSession,
  endLoginSession,
  getLoginSession,
  type HeadlessLoginVendor,
  type LoginInstructions,
  type LoginOutcome,
  type LoginSession,
  type LoginSessionSnapshot,
  type LoginSessionStatus,
  removeAccountDirectory,
  startHeadlessLogin,
  submitLoginCode
} from './login'
export { probeAccountQuota, type QuotaCollector, startQuotaCollector } from './quota'
export { stopHarnessProcesses } from './runner'
export type { HarnessAccount, HarnessVendor } from './types'

const ADAPTERS: Record<HarnessVendor, HarnessAdapter> = {
  claude_cli: claudeAdapter,
  codex_cli: codexAdapter,
  agy_cli: agyAdapter
}

// Above the longest answers seen from high-effort reasoning.
const DEFAULT_TIMEOUT_MS = 15 * 60_000
const VERSION_TIMEOUT_MS = 10_000

export interface CliHarnessInput {
  account: HarnessAccount
  upstreamModel: string
  request: CanonicalChatRequest
  /** The client's connection. */
  signal?: AbortSignal
  /** Execution timeout after a concurrency slot is acquired. */
  timeoutMs?: number
  /** Queue wait timeout before failing fast when slots are saturated. */
  queueTimeoutMs?: number
}

export type CliHarnessResult = CanonicalChatResponse | AsyncIterable<CanonicalStreamEvent>

interface Limits {
  signal: AbortSignal
  /** Why `signal` fired, as the error the caller should see. */
  reason: () => Error
}

const limitsOf = (client: AbortSignal | undefined, timeoutMs: number): Limits => {
  const timeout = AbortSignal.timeout(timeoutMs)
  return {
    signal: client === undefined ? timeout : AbortSignal.any([client, timeout]),
    // An AbortError is how the account pool recognises a client that left,
    // which must not cool the account down.
    reason: () =>
      client?.aborted === true
        ? new DOMException('The client closed the request', 'AbortError')
        : new GatewayError('upstream_timeout', 'The CLI harness did not answer in time.')
  }
}

const exitError = async (child: HarnessProcess): Promise<GatewayError> => {
  const { exitCode, stderr, startError } = await child.exited
  if (startError !== undefined) {
    return new GatewayError('upstream_error', 'The CLI harness could not be started.', { cause: startError })
  }
  return harnessError({ message: `exit code ${exitCode}: ${stderr}` })
}

/** The parsed output, up to and including a `finish` or `error` if it has one. */
const parseOutput = async function* (
  child: HarnessProcess,
  parser: HarnessParser,
  signal: AbortSignal
): AsyncGenerator<CanonicalStreamEvent, void, void> {
  try {
    for await (const line of child.lines()) {
      // What a CLI prints on its way down is about being stopped.
      if (signal.aborted) return
      for (const event of parser.push(line)) {
        yield event
        if (event.type === 'finish' || event.type === 'error') return
      }
    }
  } catch (err) {
    // The pipe breaks when the CLI is killed or never started. The reader
    // below has a better explanation for both.
    logger.debug({ err }, 'harness stdout closed early')
  }
}

/** One run's events, ending with a single `finish` or `error`. */
const readEvents = async function* (
  child: HarnessProcess,
  parser: HarnessParser,
  limits: Limits
): AsyncGenerator<CanonicalStreamEvent, void, void> {
  const state = { answered: false }
  try {
    for await (const event of parseOutput(child, parser, limits.signal)) {
      state.answered = event.type === 'finish'
      yield event
      if (event.type === 'finish' || event.type === 'error') return
    }
    if (!limits.signal.aborted) {
      yield { type: 'error', error: await exitError(child) }
      return
    }
    const reason = limits.reason()
    if (!(reason instanceof GatewayError)) throw reason
    yield { type: 'error', error: reason }
  } finally {
    if (state.answered) child.letExit()
    else child.terminate()
  }
}

const cleanUp = async (
  accountDir: string,
  leftovers: string[],
  removeWorkspace: () => Promise<void>
): Promise<void> => {
  try {
    await Promise.all([
      removeWorkspace(),
      ...leftovers.map((name) => rm(path.join(accountDir, name), { recursive: true, force: true }))
    ])
  } catch (err) {
    logger.warn({ err }, 'could not clean up after a CLI harness')
  }
}

/** Without a process there is no exit to clean up after. */
const startOrRemove = async (start: () => HarnessProcess, { remove }: Workspace): Promise<HarnessProcess> => {
  try {
    return start()
  } catch (error) {
    await remove()
    throw error
  }
}

const startRun = async (input: CliHarnessInput): Promise<AsyncGenerator<CanonicalStreamEvent, void, void>> => {
  const { account, upstreamModel, request } = input
  const vendor = harnessVendorOf(account.vendor)
  const adapter = ADAPTERS[vendor]
  const { systemPrompt, userPrompt } = serializePrompt(request)
  const { accountDir, env } = await prepareAccount(account)
  const waitMs = input.queueTimeoutMs === undefined ? queueTimeoutMs() : input.queueTimeoutMs
  const release = await acquireSlot(vendor, input.signal, waitMs)
  try {
    const executionTimeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs
    const limits = limitsOf(input.signal, executionTimeoutMs)
    const workspace = await createWorkspace(adapter.systemPromptVia === 'file' ? systemPrompt : undefined)
    const { cwd, systemPromptFile } = workspace
    const start = (): HarnessProcess => {
      if (input.signal?.aborted === true) throw new NotDispatchedError()
      const { args, stdin } = adapter.buildCommand({
        upstreamModel,
        cwd,
        userPrompt,
        systemPrompt,
        systemPromptFile,
        reasoning: request.reasoning
      })
      return startHarnessProcess({ vendor, accountId: account.id, args, env, cwd, stdin, signal: limits.signal })
    }
    const child = await startOrRemove(start, workspace)
    const parser = adapter.createParser()
    // Tied to the process rather than to the reader: a stream that nobody
    // finishes reading must not keep its slot.
    const cleanedUp = child.exited.then(() => {
      release()
      const sessionId = parser.sessionId()
      const leftovers = sessionId === undefined || adapter.leftovers === undefined ? [] : adapter.leftovers(sessionId)
      return cleanUp(accountDir, leftovers, workspace.remove)
    })
    pendingWrites.track(cleanedUp)
    return readEvents(child, parser, limits)
  } catch (error) {
    release()
    throw error
  }
}

/**
 * Waits for the first real output. A refused account is then a rejection
 * instead of an event, while the router can still try the next one.
 */
const settleStart = async (
  events: AsyncGenerator<CanonicalStreamEvent, void, void>
): Promise<AsyncIterable<CanonicalStreamEvent>> => {
  const seen: CanonicalStreamEvent[] = []
  const readFirst = async (): Promise<void> => {
    const next = await events.next()
    if (next.done === true) return
    if (next.value.type === 'error') {
      // Lets the generator run its `finally`, which stops the CLI.
      await events.return()
      throw next.value.error
    }
    seen.push(next.value)
    if (next.value.type === 'response-metadata') await readFirst()
  }
  await readFirst()
  return (async function* () {
    try {
      yield* seen
      yield* events
    } finally {
      // `yield*` does not reach `events` when the reader stops during `seen`.
      await events.return()
    }
  })()
}

const UNSUPPORTED_SETTINGS = [
  'maxOutputTokens',
  'temperature',
  'topP',
  'topK',
  'presencePenalty',
  'frequencyPenalty',
  'stopSequences',
  'seed'
] as const

/** The CLIs have no flags for these; the answer is given without them. */
const warningsOf = (request: CanonicalChatRequest): SharedV4Warning[] => [
  ...UNSUPPORTED_SETTINGS.filter((name) => request[name] !== undefined).map((feature) => ({
    type: 'unsupported' as const,
    feature
  })),
  ...(request.responseFormat?.type === 'json' ? [{ type: 'unsupported' as const, feature: 'responseFormat' }] : [])
]

interface Collected {
  blocks: Map<string, { type: 'text' | 'reasoning'; deltas: string[] }>
  id: string
  model: string
}

const collectEvent = (into: Collected, event: CanonicalStreamEvent): void => {
  switch (event.type) {
    case 'response-metadata':
      if (event.id !== undefined) into.id = event.id
      if (event.modelId !== undefined) into.model = event.modelId
      return
    case 'text-start':
      into.blocks.set(event.id, { type: 'text', deltas: [] })
      return
    case 'reasoning-start':
      into.blocks.set(event.id, { type: 'reasoning', deltas: [] })
      return
    case 'text-delta':
    case 'reasoning-delta':
      into.blocks.get(event.id)?.deltas.push(event.delta)
      return
  }
}

const collectResponse = async (
  events: AsyncIterable<CanonicalStreamEvent>,
  { upstreamModel, request }: CliHarnessInput
): Promise<CanonicalChatResponse> => {
  const collected: Collected = { blocks: new Map(), id: `harness-${randomUUID()}`, model: upstreamModel }
  for await (const event of events) {
    if (event.type === 'error') throw event.error
    if (event.type === 'finish') {
      return {
        id: collected.id,
        model: collected.model,
        createdAtMs: dayjs().valueOf(),
        content: [...collected.blocks.values()].map(({ type, deltas }) => ({ type, text: deltas.join('') })),
        finishReason: event.finishReason,
        usage: event.usage,
        warnings: warningsOf(request)
      }
    }
    collectEvent(collected, event)
  }
  throw new GatewayError('upstream_error', 'The CLI harness could not complete the request.')
}

/**
 * Rejects with a GatewayError when the account fails before its first
 * output. A streamed answer that fails later ends in an `error` event.
 */
export const executeCliHarness = async (input: CliHarnessInput): Promise<CliHarnessResult> => {
  const events = await settleStart(await startRun(input))
  return input.request.stream ? events : collectResponse(events, input)
}

/** The installed versions; null for a CLI that is missing or does not run. */
export const getHarnessVersions = async (): Promise<Record<HarnessVendor, string | null>> => {
  const versionOf = async (vendor: HarnessVendor): Promise<string | null> => {
    const { exitCode, stdout } = await runHarnessCommand({
      vendor,
      args: ['--version'],
      env: buildHarnessEnv(vendor, path.join(tmpdir(), 'rialto-version-check')),
      signal: AbortSignal.timeout(VERSION_TIMEOUT_MS)
    })
    const version = /\d+\.\d+\.\d+[\w.-]*/.exec(stdout)
    return exitCode === 0 && version !== null ? version[0] : null
  }
  const [claude, codex, agy] = await Promise.all(CLI_VENDORS.map(versionOf))
  return { claude_cli: claude, codex_cli: codex, agy_cli: agy }
}
