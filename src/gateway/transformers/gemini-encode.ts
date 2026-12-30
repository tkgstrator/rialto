/** Gemini, response side: a GenerateContentResponse, whole or in chunks. */
import type { SharedV4ProviderMetadata } from '@ai-sdk/provider'
import { errorBody } from '@/core/error-response'
import { type CanonicalChatResponse, type CanonicalFinishReason, type CanonicalUsage, GatewayError } from '@/core/ir'
import dayjs from '@/lib/dayjs'
import { type Block, type BlockEvent, toBlocks } from './blocks'
import { signatureOf } from './reasoning'
import {
  type ChatEncoder,
  type EncodeContext,
  fileAsBase64,
  isClientToolCall,
  normalizeToolCallId,
  parseToolInput,
  type SseFrame
} from './shared'

type Part = Record<string, unknown>

// Tool calls end with STOP here; the parts say that there are calls.
const FINISH_REASONS: Record<CanonicalFinishReason['unified'], string> = {
  stop: 'STOP',
  length: 'MAX_TOKENS',
  'content-filter': 'SAFETY',
  'tool-calls': 'STOP',
  error: 'OTHER',
  interrupted: 'OTHER',
  other: 'STOP'
}

const usageFields = (usage: CanonicalUsage): Part => {
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: usage.outputTokens - usage.reasoningTokens,
    thoughtsTokenCount: usage.reasoningTokens,
    cachedContentTokenCount: usage.cacheReadTokens,
    totalTokenCount: prompt + usage.outputTokens
  }
}

const signatureField = (metadata: SharedV4ProviderMetadata | undefined): Part => {
  const thoughtSignature = signatureOf(metadata, 'google')
  return thoughtSignature === undefined ? {} : { thoughtSignature }
}

const callPart = (id: string, name: string, input: string, metadata: SharedV4ProviderMetadata | undefined): Part => ({
  functionCall: { id, name, args: parseToolInput(input) },
  ...signatureField(metadata)
})

type FilePart = Extract<CanonicalChatResponse['content'][number], { type: 'file' }>

const filePart = (file: FilePart): Part => {
  const { mediaType: mimeType, data, providerMetadata } = file
  const media =
    data.type === 'url'
      ? { fileData: { mimeType, fileUri: data.url.href } }
      : { inlineData: { mimeType, data: fileAsBase64(file) } }
  return { ...media, ...signatureField(providerMetadata) }
}

const responseParts = (response: CanonicalChatResponse): Part[] =>
  response.content.flatMap((part): Part[] => {
    if (part.type === 'text') return [{ text: part.text, ...signatureField(part.providerMetadata) }]
    if (part.type === 'reasoning') {
      return [{ text: part.text, thought: true, ...signatureField(part.providerMetadata) }]
    }
    if (part.type === 'file') return [filePart(part)]
    if (!isClientToolCall(part)) return []
    return [callPart(normalizeToolCallId(part.toolCallId), part.toolName, part.input, part.providerMetadata)]
  })

const contentResponse = ({ id, model, createdAtMs }: EncodeContext, parts: Part[], finish?: string): Part => ({
  candidates: [{ index: 0, content: { role: 'model', parts }, ...(finish !== undefined && { finishReason: finish }) }],
  modelVersion: model,
  responseId: id,
  createTime: dayjs(createdAtMs).toISOString()
})

/** The part a finished block leaves behind, if its deltas did not say it. */
const endParts = (block: Block): Part[] => {
  // Calls are never sent in pieces.
  if (block.kind === 'tool') return [callPart(block.toolCallId, block.toolName, block.text, block.metadata)]
  const signature = signatureField(block.metadata)
  if (Object.keys(signature).length === 0) return []
  return [block.kind === 'reasoning' ? { text: '', thought: true, ...signature } : { text: '', ...signature }]
}

const eventParts = (event: BlockEvent): Part[] => {
  if (event.type === 'end') return endParts(event.block)
  if (event.type === 'part') return event.part.type === 'file' ? [filePart(event.part)] : []
  if (event.type !== 'delta' || event.block.kind === 'tool') return []
  return [event.block.kind === 'reasoning' ? { text: event.delta, thought: true } : { text: event.delta }]
}

export const geminiEncoder: ChatEncoder = {
  encodeResponse: (response, context) => ({
    ...contentResponse(context, responseParts(response), FINISH_REASONS[response.finishReason.unified]),
    usageMetadata: usageFields(response.usage)
  }),

  encodeStream: async function* (events, context): AsyncGenerator<SseFrame> {
    for await (const event of toBlocks(events)) {
      if (event.type === 'error') {
        yield { data: errorBody(event.error, context.path) }
      } else if (event.type === 'finish') {
        if (event.finish === 'interrupted' || event.finish === 'error') {
          const error = new GatewayError('upstream_error', 'The upstream stream was interrupted.')
          yield { data: errorBody(error, context.path) }
        } else {
          const last = contentResponse(context, [], FINISH_REASONS[event.finish])
          yield { data: { ...last, usageMetadata: usageFields(event.usage) } }
        }
      } else {
        const parts = eventParts(event)
        if (parts.length > 0) yield { data: contentResponse(context, parts) }
      }
    }
  }
}
