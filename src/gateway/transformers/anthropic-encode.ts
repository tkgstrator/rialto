/** Anthropic Messages, response side: one JSON message, or its SSE events. */
import type { JSONObject, SharedV4ProviderMetadata } from '@ai-sdk/provider'
import { errorBody } from '@/core/error-response'
import { type CanonicalChatResponse, type CanonicalFinishReason, type CanonicalUsage, GatewayError } from '@/core/ir'
import { type Block, type BlockEvent, toBlocks } from './blocks'
import { signatureOf } from './reasoning'
import {
  type ChatEncoder,
  finishOf,
  isClientToolCall,
  isRecord,
  normalizeToolCallId,
  parseToolInput,
  type SseFrame
} from './shared'

const STOP_REASONS: Record<CanonicalFinishReason['unified'], string> = {
  stop: 'end_turn',
  length: 'max_tokens',
  'content-filter': 'refusal',
  'tool-calls': 'tool_use',
  error: 'end_turn',
  interrupted: 'end_turn',
  other: 'end_turn'
}

// Reasons Anthropic itself gave that say more than the unified one.
const NATIVE_REASONS: ReadonlySet<string | undefined> = new Set([
  'stop_sequence',
  'pause_turn',
  'model_context_window_exceeded'
])

const stopFields = (
  unified: CanonicalFinishReason['unified'],
  raw: string | undefined,
  metadata: SharedV4ProviderMetadata | undefined
): JSONObject => {
  const sequence = metadata?.anthropic?.stopSequence
  return {
    stop_reason: raw !== undefined && NATIVE_REASONS.has(raw) ? raw : STOP_REASONS[unified],
    stop_sequence: typeof sequence === 'string' ? sequence : null
  }
}

const usageFields = (usage: CanonicalUsage): JSONObject => ({
  input_tokens: usage.inputTokens,
  cache_creation_input_tokens: usage.cacheWriteTokens,
  cache_read_input_tokens: usage.cacheReadTokens,
  output_tokens: usage.outputTokens
})

const redactedDataOf = (metadata: SharedV4ProviderMetadata | undefined): string | undefined => {
  const data = metadata?.anthropic?.redactedData
  return typeof data === 'string' ? data : undefined
}

const thinkingBlock = (text: string, metadata: SharedV4ProviderMetadata | undefined): JSONObject => {
  const redacted = redactedDataOf(metadata)
  if (redacted !== undefined) return { type: 'redacted_thinking', data: redacted }
  const signature = signatureOf(metadata, 'anthropic')
  return { type: 'thinking', thinking: text, signature: signature === undefined ? '' : signature }
}

type VendorPart = Extract<BlockEvent, { type: 'part' }>['part']

/**
 * Of the tools a vendor runs, only a web search has blocks here. Its result
 * arrives in the SDK's spelling; other vendors' results have another shape
 * and are left out together with their call.
 */
const vendorBlock = (part: VendorPart, searches: Set<string>): Record<string, unknown> | null => {
  // The format has no block for a generated file.
  if (part.type === 'file') return { type: 'text', text: `[${part.mediaType} output omitted]` }
  if (part.type === 'tool-call' && part.providerExecuted === true && part.toolCallId.startsWith('srvtoolu_')) {
    if (part.toolName !== 'web_search') return null
    searches.add(part.toolCallId)
    return { type: 'server_tool_use', id: part.toolCallId, name: 'web_search', input: parseToolInput(part.input) }
  }
  if (part.type !== 'tool-result' || !searches.has(part.toolCallId)) return null
  const content = Array.isArray(part.result)
    ? part.result.filter(isRecord).map(({ url, title, pageAge, encryptedContent }) => ({
        type: 'web_search_result',
        url,
        title: title === undefined ? url : title,
        page_age: pageAge === undefined ? null : pageAge,
        encrypted_content: encryptedContent
      }))
    : { type: 'web_search_tool_result_error', error_code: errorCodeOf(part.result) }
  return { type: 'web_search_tool_result', tool_use_id: part.toolCallId, content }
}

const errorCodeOf = (result: unknown): string =>
  isRecord(result) && typeof result.errorCode === 'string' ? result.errorCode : 'unavailable'

const contentBlocks = (response: CanonicalChatResponse): Record<string, unknown>[] => {
  const searches = new Set<string>()
  return response.content.flatMap((part): Record<string, unknown>[] => {
    if (part.type === 'text') return part.text.length === 0 ? [] : [{ type: 'text', text: part.text }]
    if (part.type === 'reasoning') {
      const isEmpty = part.text.length === 0 && signatureOf(part.providerMetadata, 'anthropic') === undefined
      return isEmpty ? [] : [thinkingBlock(part.text, part.providerMetadata)]
    }
    if (isClientToolCall(part)) {
      const id = normalizeToolCallId(part.toolCallId)
      return [{ type: 'tool_use', id, name: part.toolName, input: parseToolInput(part.input) }]
    }
    const block = vendorBlock(part, searches)
    return block === null ? [] : [block]
  })
}

const frame = (data: Record<string, unknown> & { type: string }): SseFrame => ({ event: data.type, data })

const startBlock = (block: Block): JSONObject => {
  if (block.kind === 'text') return { type: 'text', text: '' }
  if (block.kind === 'tool') return { type: 'tool_use', id: block.toolCallId, name: block.toolName, input: {} }
  const redacted = redactedDataOf(block.metadata)
  return redacted === undefined
    ? { type: 'thinking', thinking: '', signature: '' }
    : { type: 'redacted_thinking', data: redacted }
}

const blockDelta = (block: Block, delta: string): JSONObject => {
  if (block.kind === 'text') return { type: 'text_delta', text: delta }
  return block.kind === 'tool'
    ? { type: 'input_json_delta', partial_json: delta }
    : { type: 'thinking_delta', thinking: delta }
}

/** A thinking block's signature is its last delta. */
const signatureFrames = (block: Block, index: number): SseFrame[] => {
  if (block.kind !== 'reasoning' || redactedDataOf(block.metadata) !== undefined) return []
  const signature = signatureOf(block.metadata, 'anthropic')
  return signature === undefined
    ? []
    : [frame({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature } })]
}

export const anthropicEncoder: ChatEncoder = {
  encodeResponse: (response, { id, model }) => ({
    id: `msg_${id}`,
    type: 'message',
    role: 'assistant',
    model,
    content: contentBlocks(response),
    ...stopFields(
      finishOf(response.finishReason, response.content.some(isClientToolCall)),
      response.finishReason.raw,
      response.providerMetadata
    ),
    usage: usageFields(response.usage)
  }),

  encodeStream: async function* (events, { id, model, path }) {
    const state = { index: 0 }
    const searches = new Set<string>()
    yield frame({
      type: 'message_start',
      message: {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        // Not known yet; message_delta carries the real counts.
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }
      }
    })
    for await (const event of toBlocks(events)) {
      const { index } = state
      switch (event.type) {
        case 'start':
          yield frame({ type: 'content_block_start', index, content_block: startBlock(event.block) })
          break
        case 'delta':
          yield frame({ type: 'content_block_delta', index, delta: blockDelta(event.block, event.delta) })
          break
        case 'end':
          yield* signatureFrames(event.block, index)
          yield frame({ type: 'content_block_stop', index })
          state.index += 1
          break
        case 'part': {
          const block = vendorBlock(event.part, searches)
          if (block === null) break
          yield frame({ type: 'content_block_start', index, content_block: block })
          yield frame({ type: 'content_block_stop', index })
          state.index += 1
          break
        }
        case 'finish':
          if (event.finish === 'interrupted' || event.finish === 'error') {
            const error = new GatewayError('upstream_error', 'The upstream stream was interrupted.')
            yield { event: 'error', data: errorBody(error, path) }
            break
          }
          yield frame({
            type: 'message_delta',
            delta: stopFields(event.finish, event.raw, event.metadata),
            usage: usageFields(event.usage)
          })
          yield frame({ type: 'message_stop' })
          break
        case 'error':
          yield { event: 'error', data: errorBody(event.error, path) }
          break
      }
    }
  }
}
