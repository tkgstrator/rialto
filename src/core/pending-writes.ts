/**
 * Work nobody waits for while the server runs, but that must be finished
 * before it exits: request logs, account state, clean-up after a CLI.
 */

/** Whether `work` settled, either way, within `timeoutMs`. */
export const settlesWithin = async (work: Promise<unknown>, timeoutMs: number): Promise<boolean> => {
  const state: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined }
  const expired = new Promise<false>((resolve) => {
    state.timer = setTimeout(() => resolve(false), timeoutMs)
  })
  const settled = work.then(
    () => true,
    () => true
  )
  try {
    return await Promise.race([settled, expired])
  } finally {
    clearTimeout(state.timer)
  }
}

export interface PendingWrites {
  /** Failures are the caller's to handle; here they only count as done. */
  track: (work: Promise<unknown>) => void
  /** False when something was still unfinished after `timeoutMs`. */
  flush: (timeoutMs: number) => Promise<boolean>
}

export const createPendingWrites = (): PendingWrites => {
  const pending = new Set<Promise<void>>()

  // Again until nothing is left: one write can lead to another.
  const settleAll = async (): Promise<void> => {
    if (pending.size === 0) return
    await Promise.all(pending)
    await settleAll()
  }

  return {
    track: (work) => {
      const done = (): void => {
        pending.delete(tracked)
      }
      const tracked: Promise<void> = work.then(done, done)
      pending.add(tracked)
    },
    flush: (timeoutMs) => settlesWithin(settleAll(), timeoutMs)
  }
}

/** The process-wide set, flushed by src/shutdown.ts. */
export const pendingWrites: PendingWrites = createPendingWrites()
