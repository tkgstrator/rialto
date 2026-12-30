/**
 * Answers a chat request with a vendor's own CLI, signed in to one of the
 * operator's subscriptions. A subclass only knows its CLI's flags and output
 * format; processes, slots and isolation are the harness runner's.
 */
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { SharedV4Warning } from '@ai-sdk/provider'
import type { CanonicalChatRequest, CanonicalChatResponse, CanonicalStreamEvent } from '@/core/ir'
import { GatewayError, NotDispatchedError } from '@/core/ir'
import { pendingWrites } from '@/core/pending-writes'
import type { CliVendor } from '@/core/vendors'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { harnessError, redactDetail } from '../harnesses/events'
import { serializePrompt } from '../harnesses/prompt'
import {
  acquireSlot,
  createWorkspace,
  type HarnessCommandResult,
  type HarnessProcess,
  prepareAccount,
  queueTimeoutMs,
  runHarnessCommand,
  startHarnessProcess,
  type Workspace
} from '../harnesses/runner'
import type { HarnessAdapter, HarnessCommand, HarnessInput, HarnessParser } from '../harnesses/types'
import {
  type AccountProbe,
  type AuthCheck,
  BaseProvider,
  type ProviderAccount,
  type ProviderChatArgs,
  type ProviderChatResult
} from './base'

// Above the longest answers seen from high-effort reasoning.
const DEFAULT_TIMEOUT_MS = 15 * 60_000
const PROBE_TIMEOUT_MS = 30_000

export type ProbeCommandRunner = (args: string[]) => Promise<HarnessCommandResult>

/**
 * Why no CLI can answer the request the way it asks; null when they can.
 *
 * Sampling settings shape an answer and are left out with a warning. These
 * are different: a client parses JSON, or relies on where the text ends or on
 * how long, and dear, it can get, and is let down by an answer that ignores
 * them. Anthropic's format requires max_tokens, so its requests all have one.
 */
export const outputRefusal = (request: CanonicalChatRequest): string | null => {
  const { responseFormat, stopSequences, maxOutputTokens } = request
  if (responseFormat?.type === 'json') {
    return 'Structured output (JSON) is not supported on CLI harness targets; configure an API key target for this model.'
  }
  if (stopSequences !== undefined && stopSequences.length > 0) {
    return 'Stop sequences are not supported on CLI harness targets; configure an API key target for this model.'
  }
  if (maxOutputTokens !== undefined) {
    return 'An output limit (max_tokens) is not supported on CLI harness targets; configure an API key target for this model.'
  }
  return null
}

const hasTools = (request: CanonicalChatRequest): boolean => request.tools !== undefined && request.tools.length > 0

const hasMultimodalOrToolHistory = (request: CanonicalChatRequest): boolean =>
  request.messages.some((message) => {
    if (message.role === 'tool') return true
    if (typeof message.content === 'string') return false
    return message.content.some(
      (part) => part.type === 'file' || part.type === 'tool-call' || part.type === 'tool-result'
    )
  })

export const classifyProbeFailure = ({ exitCode, stdout, stderr, startError }: HarnessCommandResult): AuthCheck => {
  const detail = startError === undefined ? `${stderr}\n${stdout}` : startError.message
  const reason = redactDetail(detail)
  // Only a clear "not signed in" counts: an account marked invalid waits for
  // an operator, so a network fault must not get it there.
  return startError === undefined &&
    exitCode !== null &&
    harnessError({ message: detail }).code === 'upstream_auth_failed'
    ? { state: 'invalid', reason }
    : { state: 'unknown', reason }
}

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

const UNSUPPORTED_SETTINGS = ['temperature', 'topP', 'topK', 'presencePenalty', 'frequencyPenalty', 'seed'] as const

/** The CLIs have no flags for these; the answer is given without them. */
const warningsOf = (request: CanonicalChatRequest): SharedV4Warning[] =>
  UNSUPPORTED_SETTINGS.filter((name) => request[name] !== undefined).map((feature) => ({
    type: 'unsupported',
    feature
  }))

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
  { upstreamModel, request }: ProviderChatArgs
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

export abstract class CliProvider extends BaseProvider {
  readonly kind = 'cli_harness' as const
  abstract readonly vendor: CliVendor

  abstract readonly binary: string
  /** The variable that points the CLI at the account's own directory. */
  abstract readonly configEnv: string
  abstract readonly systemPromptVia: HarnessAdapter['systemPromptVia']

  abstract buildCommand(input: HarnessInput): HarnessCommand
  abstract createParser(): HarnessParser
  protected abstract probeWith(run: ProbeCommandRunner): Promise<AccountProbe>

  /** Files a run leaves in the account directory, relative to it. */
  leftovers(_sessionId: string): string[] {
    return []
  }

  refuseOutput(request: CanonicalChatRequest): string | null {
    return outputRefusal(request)
  }

  refuseRequest(request: CanonicalChatRequest): string | null {
    if (hasTools(request)) {
      return 'Tools are not supported on CLI harness targets; configure an API key target for this model.'
    }
    if (hasMultimodalOrToolHistory(request)) {
      return 'Multimodal inputs and tool history are not supported on CLI harness targets; configure an API key target for this model.'
    }
    return this.refuseOutput(request)
  }

  /**
   * Rejects with a GatewayError when the account fails before its first
   * output. A streamed answer that fails later ends in an `error` event.
   */
  async executeChat(args: ProviderChatArgs): Promise<ProviderChatResult> {
    // The router keeps such requests away; this is for whoever does not ask it.
    const refusal = this.refuseOutput(args.request)
    if (refusal !== null) throw new GatewayError('invalid_request', refusal)
    const events = await settleStart(await this.startRun(args))
    return args.request.stream ? events : collectResponse(events, args)
  }

  async probe(account: ProviderAccount, signal?: AbortSignal): Promise<AccountProbe> {
    const { env } = await prepareAccount(account)
    return this.probeWith((args) => {
      const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
      return runHarnessCommand({
        vendor: this.vendor,
        accountId: account.id,
        args,
        env,
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      })
    })
  }

  toHarnessAdapter(): HarnessAdapter {
    return {
      systemPromptVia: this.systemPromptVia,
      buildCommand: (input) => this.buildCommand(input),
      createParser: () => this.createParser(),
      leftovers: (sessionId) => this.leftovers(sessionId)
    }
  }

  private async startRun(input: ProviderChatArgs): Promise<AsyncGenerator<CanonicalStreamEvent, void, void>> {
    const { account, upstreamModel, request } = input
    const { vendor } = this
    const { systemPrompt, userPrompt } = serializePrompt(request)
    const { accountDir, env } = await prepareAccount(account)
    const waitMs = input.queueTimeoutMs === undefined ? queueTimeoutMs() : input.queueTimeoutMs
    const release = await acquireSlot(vendor, input.signal, waitMs)
    try {
      const executionTimeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs
      const limits = limitsOf(input.signal, executionTimeoutMs)
      const workspace = await createWorkspace(this.systemPromptVia === 'file' ? systemPrompt : undefined)
      const { cwd, systemPromptFile } = workspace
      const start = (): HarnessProcess => {
        if (input.signal?.aborted === true) throw new NotDispatchedError()
        const { args, stdin } = this.buildCommand({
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
      const parser = this.createParser()
      // Tied to the process rather than to the reader: a stream that nobody
      // finishes reading must not keep its slot.
      const cleanedUp = child.exited.then(() => {
        release()
        const sessionId = parser.sessionId()
        const leftovers = sessionId === undefined ? [] : this.leftovers(sessionId)
        return cleanUp(accountDir, leftovers, workspace.remove)
      })
      pendingWrites.track(cleanedUp)
      return readEvents(child, parser, limits)
    } catch (error) {
      release()
      throw error
    }
  }
}
