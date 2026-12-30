/**
 * Canonical stream events put in the order the wire formats need.
 *
 * Vendors may interleave: two tool calls written in parallel, or text left
 * open while a call begins. Wire formats describe one block after another,
 * so a block that begins while a tool call is being written waits for it.
 * Encoders then only ever see start, delta…, end.
 */
import type { SharedV4ProviderMetadata } from '@ai-sdk/provider'
import type { CanonicalFinishReason, CanonicalStreamEvent, CanonicalUsage, GatewayError } from '@/core/ir'
import { signatureOf } from './reasoning'
import { finishOf, normalizeToolCallId } from './shared'

export type Block = { id: string; text: string; metadata: SharedV4ProviderMetadata } & (
  | { kind: 'text' }
  | { kind: 'reasoning' }
  | { kind: 'tool'; toolCallId: string; toolName: string }
)

type PartEvent = Extract<CanonicalStreamEvent, { type: 'file' | 'source' | 'tool-call' | 'tool-result' }>

export type BlockEvent =
  | { type: 'start'; block: Block }
  | { type: 'delta'; block: Block; delta: string }
  /** `block.text` is complete, and `block.metadata` final. */
  | { type: 'end'; block: Block }
  /** Files, sources, and tools the vendor ran itself. */
  | { type: 'part'; part: PartEvent }
  | {
      type: 'finish'
      finish: CanonicalFinishReason['unified']
      usage: CanonicalUsage
      raw: string | undefined
      metadata: SharedV4ProviderMetadata | undefined
    }
  | { type: 'error'; error: GatewayError }

type Entry = { part: PartEvent } | { block: Block; unsent: string; started: boolean; ended: boolean }
type OpenBlock = Extract<Entry, { block: Block }>

const isOpenBlock = (entry: Entry): entry is OpenBlock => 'block' in entry

const createSequencer = () => {
  const queue: Entry[] = []
  const seenTools = new Set<string>()
  const vendorTools = new Set<string>()

  const find = (id: string): OpenBlock | undefined =>
    queue.filter(isOpenBlock).find((entry) => entry.block.id === id && !entry.ended)

  const open = (block: Block): OpenBlock => {
    const entry = { block, unsent: '', started: false, ended: false }
    queue.push(entry)
    return entry
  }

  const openProse = (kind: 'text' | 'reasoning', id: string): OpenBlock => {
    const existing = find(id)
    return existing === undefined ? open({ kind, id, text: '', metadata: {} }) : existing
  }

  const openTool = (id: string, toolName: string): OpenBlock => {
    seenTools.add(id)
    return open({ kind: 'tool', id, toolCallId: normalizeToolCallId(id), toolName, text: '', metadata: {} })
  }

  const append = (entry: OpenBlock | undefined, text: string, metadata?: SharedV4ProviderMetadata): void => {
    if (entry === undefined) return
    entry.block.text += text
    entry.unsent += text
    if (metadata === undefined) return
    for (const [provider, fields] of Object.entries(metadata)) {
      entry.block.metadata[provider] = { ...entry.block.metadata[provider], ...fields }
    }
  }

  const close = (entry: OpenBlock | undefined, metadata?: SharedV4ProviderMetadata): void => {
    if (entry === undefined) return
    append(entry, '', metadata)
    entry.ended = true
  }

  /** One queue entry as far as it can go, and whether it is finished. */
  const advance = (entry: Entry): { events: BlockEvent[]; done: boolean } => {
    if (!isOpenBlock(entry)) return { events: [{ type: 'part', part: entry.part }], done: true }
    const { block } = entry
    // Prose gives way to whatever comes next; more of it opens a new block.
    const done = entry.ended || (block.kind !== 'tool' && queue.length > 1)
    // Vendors announce blocks they then leave empty, and Anthropic refuses
    // empty text when the client sends it back.
    const hasContent = block.kind === 'tool' || block.text.length > 0
    const onlySigned = done && block.kind === 'reasoning' && signatureOf(block.metadata, 'openai') !== undefined
    if (!entry.started && !hasContent && !onlySigned) return { events: [], done }
    const events: BlockEvent[] = [
      ...(entry.started ? [] : [{ type: 'start' as const, block }]),
      ...(entry.unsent.length === 0 ? [] : [{ type: 'delta' as const, block, delta: entry.unsent }]),
      ...(done ? [{ type: 'end' as const, block }] : [])
    ]
    entry.started = true
    entry.unsent = ''
    return { events, done }
  }

  const drain = (): BlockEvent[] => {
    const [head] = queue
    if (head === undefined) return []
    const { events, done } = advance(head)
    if (!done) return events
    queue.shift()
    return [...events, ...drain()]
  }

  const finish = (event: Extract<CanonicalStreamEvent, { type: 'finish' }>): BlockEvent[] => {
    for (const entry of queue.filter(isOpenBlock)) entry.ended = true
    return [
      ...drain(),
      {
        type: 'finish',
        finish: finishOf(event.finishReason, seenTools.size > 0),
        usage: event.usage,
        raw: event.finishReason.raw,
        metadata: event.providerMetadata
      }
    ]
  }

  const receiveToolCall = (event: Extract<CanonicalStreamEvent, { type: 'tool-call' }>): void => {
    if (event.providerExecuted === true) {
      queue.push({ part: event })
      return
    }
    // The call repeats what was streamed before it; only a vendor that did
    // not stream the arguments says anything new here.
    const streamed = find(event.toolCallId)
    if (streamed === undefined && seenTools.has(event.toolCallId)) return
    const entry = streamed === undefined ? openTool(event.toolCallId, event.toolName) : streamed
    append(entry, entry.block.text.length === 0 ? event.input : '')
    close(entry, event.providerMetadata)
  }

  return (event: CanonicalStreamEvent): BlockEvent[] => {
    switch (event.type) {
      case 'text-start':
        append(openProse('text', event.id), '', event.providerMetadata)
        break
      case 'reasoning-start': {
        // OpenAI already sends encrypted content here, before the reasoning
        // it is meant to hold; the one that counts comes at the end.
        const { openai: _incomplete, ...metadata } = event.providerMetadata === undefined ? {} : event.providerMetadata
        append(openProse('reasoning', event.id), '', metadata)
        break
      }
      case 'text-delta':
        append(openProse('text', event.id), event.delta, event.providerMetadata)
        break
      case 'reasoning-delta':
        append(openProse('reasoning', event.id), event.delta, event.providerMetadata)
        break
      case 'text-end':
      case 'reasoning-end':
        close(find(event.id), event.providerMetadata)
        break
      case 'tool-input-start':
        if (event.providerExecuted === true) vendorTools.add(event.id)
        else append(openTool(event.id, event.toolName), '', event.providerMetadata)
        break
      case 'tool-input-delta':
        if (!vendorTools.has(event.id)) append(find(event.id), event.delta, event.providerMetadata)
        break
      case 'tool-input-end':
        // Left open when nothing was streamed: the call itself follows.
        if (find(event.id)?.block.text !== '') close(find(event.id), event.providerMetadata)
        break
      case 'tool-call':
        receiveToolCall(event)
        break
      case 'tool-result':
      case 'file':
        queue.push({ part: event })
        break
      case 'source':
        // Sent along with the text it belongs to, which must not be split.
        return [{ type: 'part', part: event }]
      case 'finish':
        return finish(event)
      case 'error':
        return [{ type: 'error', error: event.error }]
      case 'response-metadata':
        return []
    }
    return drain()
  }
}

export async function* toBlocks(events: AsyncIterable<CanonicalStreamEvent>): AsyncGenerator<BlockEvent> {
  const receive = createSequencer()
  for await (const event of events) yield* receive(event)
}
