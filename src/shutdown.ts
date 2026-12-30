/**
 * Stopping without losing anything: answers under way are finished, and what
 * they cost is written down, before the process exits.
 *
 * Every step has a limit. Docker kills a container ten seconds after asking
 * it to stop, and a log write that never got its turn is lost for good, so
 * all steps together stay below that.
 */
import { z } from 'zod'
import { readEnv } from './core/env'
import { createPendingWrites, type PendingWrites, settlesWithin } from './core/pending-writes'
import { logger } from './logger'

const DEFAULT_DRAIN_MS = 4_000
const FORCE_CLOSE_MS = 250
// The runner kills a CLI that ignores SIGTERM after three seconds, and the
// request it was serving ends only then.
const SETTLE_MS = 3_500
// Whatever settling leaves unused goes to the log writes, at least a second.
const SETTLE_AND_FLUSH_MS = 4_500
const DISCONNECT_MS = 500
const FLUSH_LOGS_MS = 200

const DrainSchema = z.coerce.number().int().min(0).max(600_000)

/** Raise it together with the container's stop grace period. */
export const readDrainMs = (): number => {
  const raw = readEnv('RIALTO_SHUTDOWN_DRAIN_MS')
  if (raw === undefined) return DEFAULT_DRAIN_MS
  const parsed = DrainSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`RIALTO_SHUTDOWN_DRAIN_MS must be from 0 to 600000, got "${raw}"`)
  return parsed.data
}

type FetchHandler<Server> = (request: Request, server: Server) => Response | Promise<Response>

export interface RequestGate<Server> {
  fetch: FetchHandler<Server>
  close: () => void
  /** Whether every handler came to its end within `timeoutMs`. */
  settle: (timeoutMs: number) => Promise<boolean>
}

/**
 * Refuses requests once closed. The listener is gone by then, but a client
 * can still send another request over a connection it kept open.
 *
 * Also knows which handlers are still running. The server does not wait for
 * one whose connection is gone, but only the handler writes the request log.
 */
export const createRequestGate = <Server>(handler: FetchHandler<Server>): RequestGate<Server> => {
  const state = { closed: false }
  const handlers = createPendingWrites()
  return {
    fetch: (request, server) => {
      if (state.closed) {
        return Response.json(
          { error: { message: 'The server is shutting down.', type: 'server_error', code: 'service_unavailable' } },
          { status: 503, headers: { connection: 'close', 'retry-after': '5' } }
        )
      }
      const response = handler(request, server)
      if (response instanceof Promise) handlers.track(response)
      return response
    },
    settle: handlers.flush,
    close: () => {
      state.closed = true
    }
  }
}

export interface ShutdownDeps {
  /** Bun's server: `stop()` resolves once every answer is complete. */
  server: { stop: (closeActiveConnections?: boolean) => Promise<void> }
  gate: Pick<RequestGate<unknown>, 'close' | 'settle'>
  /** Timers and collectors that run beside the requests. */
  background: { stop: () => Promise<void> }[]
  stopChildren: () => Promise<void>
  writes: Pick<PendingWrites, 'flush'>
  disconnect: () => Promise<void>
  /** The log on disk, unlike `writes`, which are rows in the database. */
  flushLogs: () => Promise<void>
  exit: (code: number) => void
  drainMs: number
}

/** Returns the handler for SIGTERM and SIGINT. Repeated calls change nothing. */
export const createShutdown = (deps: ShutdownDeps): (() => Promise<void>) => {
  const run = async (): Promise<void> => {
    deps.gate.close()
    const background = Promise.allSettled(deps.background.map(({ stop }) => stop()))
    if (!(await settlesWithin(deps.server.stop(), deps.drainMs))) {
      logger.warn({ drainMs: deps.drainMs }, 'requests were still running at shutdown; closing them')
      // Their abort handlers run now, and record what was used so far.
      await settlesWithin(deps.server.stop(true), FORCE_CLOSE_MS)
    }
    const settlingSince = performance.now()
    // Together: a request that waits for a CLI ends when the CLI does.
    const [isSettled] = await Promise.all([
      deps.gate.settle(SETTLE_MS),
      settlesWithin(Promise.all([deps.stopChildren(), background]), SETTLE_MS)
    ])
    if (!isSettled) logger.error('some requests did not end before shutdown, and are missing from the log')
    // Only now: a log entry is not written before its request has ended.
    const flushMs = SETTLE_AND_FLUSH_MS - (performance.now() - settlingSince)
    if (!(await deps.writes.flush(flushMs))) logger.error('some log entries were not saved before shutdown')
    // Last, since everything above may still need the database.
    await settlesWithin(deps.disconnect(), DISCONNECT_MS)
  }

  const state: { running: Promise<void> | null } = { running: null }
  return () => {
    if (state.running !== null) return state.running
    state.running = run()
      .catch((err: unknown) => logger.error({ err }, 'shutdown did not complete cleanly'))
      // After the last thing that could be logged.
      .then(() => settlesWithin(deps.flushLogs(), FLUSH_LOGS_MS))
      .then(
        () => deps.exit(0),
        () => deps.exit(0)
      )
    return state.running
  }
}
