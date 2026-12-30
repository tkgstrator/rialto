/** Writing a streamed answer to the client, and noticing when it has left. */
import type { SseFrame } from './transformers'

// Cloudflare drops a proxied connection after 100 seconds without a byte,
// and other proxies after 60 or 30.
export const DEFAULT_KEEP_ALIVE_MS = 15_000

/** A comment, which every SSE parser skips. */
const KEEP_ALIVE = ': keepalive\n\n'

export const sse = ({ event, data }: SseFrame): string => {
  const name = event === undefined ? '' : `event: ${event}\n`
  return `${name}data: ${data === '[DONE]' ? data : JSON.stringify(data)}\n\n`
}

async function* sseChunks(frames: AsyncIterable<SseFrame>): AsyncGenerator<string> {
  for await (const frame of frames) yield sse(frame)
}

/** Gemini without `alt=sse`: one JSON array, written as it grows. */
async function* jsonArrayChunks(frames: AsyncIterable<SseFrame>): AsyncGenerator<string> {
  const state = { separator: '[' }
  for await (const { data } of frames) {
    yield `${state.separator}${JSON.stringify(data)}`
    state.separator = ',\r\n'
  }
  yield state.separator === '[' ? '[]' : ']'
}

type Next = IteratorResult<string, unknown>

/** null when `work` takes longer than `ms`; it goes on regardless. */
export const within = async <T>(work: Promise<T>, ms: number): Promise<T | null> => {
  const state: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined }
  const silence = new Promise<null>((resolve) => {
    state.timer = setTimeout(() => resolve(null), ms)
  })
  try {
    return await Promise.race([work, silence])
  } finally {
    clearTimeout(state.timer)
  }
}

export interface StreamOptions {
  /** Told at once when the client leaves. Has to end the upstream request. */
  onCancel: () => void
  keepAliveMs?: number
  /** For a client that has been waiting: sends a comment ahead of any frame. */
  isOverdue?: boolean
}

const respond = (
  chunks: AsyncGenerator<string>,
  contentType: string,
  { onCancel, keepAliveMs, isOverdue = false }: StreamOptions
): Response => {
  const encoder = new TextEncoder()
  const state: { pending: Promise<Next> | null } = { pending: null }
  const read = (): Promise<Next> => {
    if (state.pending === null) state.pending = chunks.next()
    return state.pending
  }
  const body = new ReadableStream<Uint8Array>({
    // Bun holds the headers back until there is a first byte.
    start: (controller) => {
      if (isOverdue) controller.enqueue(encoder.encode(KEEP_ALIVE))
    },
    pull: async (controller) => {
      const next = keepAliveMs === undefined ? await read() : await within(read(), keepAliveMs)
      if (next === null) {
        controller.enqueue(encoder.encode(KEEP_ALIVE))
        return
      }
      state.pending = null
      if (next.done === true) controller.close()
      else controller.enqueue(encoder.encode(next.value))
    },
    // Two steps, because the second alone may never happen: return() waits
    // for a step in progress, which can be a model that is still thinking,
    // and does nothing for what lies below a generator that has not begun.
    cancel: () => {
      onCancel()
      chunks.return(undefined).catch(() => undefined)
    }
  })
  return new Response(body, {
    // Proxies that buffer would hold the answer back until it is complete.
    headers: { 'content-type': contentType, 'cache-control': 'no-cache', 'x-accel-buffering': 'no' }
  })
}

export const sseResponse = (
  frames: AsyncIterable<SseFrame>,
  { keepAliveMs = DEFAULT_KEEP_ALIVE_MS, ...options }: StreamOptions
): Response => respond(sseChunks(frames), 'text/event-stream', { ...options, keepAliveMs })

/** Without keep-alives: JSON has no comments. */
export const jsonArrayResponse = (frames: AsyncIterable<SseFrame>, onCancel: () => void): Response =>
  respond(jsonArrayChunks(frames), 'application/json', { onCancel })
