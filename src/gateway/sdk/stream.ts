/** Reading a streamed answer, whichever backend it comes from. */
import {
  type CanonicalChatResponse,
  type CanonicalFinishReason,
  type CanonicalStreamEvent,
  GatewayError
} from '@/core/ir'
import { BilledError } from './billed-error'
import { toUpstreamError } from './errors'

export const isStream = (
  value: CanonicalChatResponse | AsyncIterable<CanonicalStreamEvent>
): value is AsyncIterable<CanonicalStreamEvent> => Symbol.asyncIterator in value

export const isFailedFinish = (unified: CanonicalFinishReason['unified']): boolean =>
  unified === 'interrupted' || unified === 'error'

// Once one of these is on its way to the client there is no going back to
// another account. Everything before them only announces what may follow.
const COMMITTING: ReadonlySet<CanonicalStreamEvent['type']> = new Set([
  'text-delta',
  'reasoning-delta',
  'tool-input-start',
  'tool-call',
  'file',
  // An answer without content is still an answer.
  'finish'
])

export interface OpenStream {
  buffered: CanonicalStreamEvent[]
  rest: AsyncIterator<CanonicalStreamEvent>
}

/** Reads up to the first real output; rejects when there is none. */
export const openStream = async (events: AsyncIterable<CanonicalStreamEvent>): Promise<OpenStream> => {
  const rest = events[Symbol.asyncIterator]()
  const buffered: CanonicalStreamEvent[] = []
  for (;;) {
    const next = await rest.next()
    if (next.done === true) {
      throw new GatewayError('upstream_error', 'The upstream ended the stream without an answer.')
    }
    if (next.value.type === 'error') {
      await rest.return?.()
      throw next.value.error
    }
    if (next.value.type === 'finish' && isFailedFinish(next.value.finishReason.unified)) {
      await rest.return?.()
      const error = new GatewayError('upstream_error', 'Upstream stream interrupted before response started')
      throw new BilledError(error, next.value.usage)
    }
    buffered.push(next.value)
    if (COMMITTING.has(next.value.type)) return { buffered, rest }
  }
}

/** The whole stream, always ending in one `finish` or one `error`. */
export async function* readStream({ buffered, rest }: OpenStream): AsyncGenerator<CanonicalStreamEvent> {
  try {
    yield* buffered
    if (buffered.at(-1)?.type === 'finish') return
    for (;;) {
      const next = await rest.next()
      if (next.done === true) {
        const error = new GatewayError(
          'upstream_error',
          'The upstream ended the stream before the answer was complete.'
        )
        yield { type: 'error', error }
        return
      }
      if (next.value.type === 'finish' && isFailedFinish(next.value.finishReason.unified)) {
        const error = new GatewayError(
          'upstream_error',
          'The upstream stream was interrupted before the answer completed.'
        )
        yield { type: 'error', error: new BilledError(error, next.value.usage) }
        return
      }
      yield next.value
      if (next.value.type === 'finish' || next.value.type === 'error') return
    }
  } catch (error) {
    yield { type: 'error', error: toUpstreamError(error) }
  } finally {
    await rest.return?.()
  }
}
