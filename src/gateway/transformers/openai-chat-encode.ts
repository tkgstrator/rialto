/** OpenAI Chat Completions, response side: a completion, or its chunks. */
import type { JSONObject } from '@ai-sdk/provider'
import { z } from 'zod'
import { errorBody } from '@/core/error-response'
import { type CanonicalChatResponse, type CanonicalFinishReason, type CanonicalUsage, GatewayError } from '@/core/ir'
import { type BlockEvent, toBlocks } from './blocks'
import {
  type ChatEncoder,
  type EncodeContext,
  fileAsMarkdown,
  finishOf,
  isClientToolCall,
  normalizeToolCallId,
  type SseFrame,
  toSeconds
} from './shared'

const FINISH_REASONS: Record<CanonicalFinishReason['unified'], string> = {
  stop: 'stop',
  length: 'length',
  'content-filter': 'content_filter',
  'tool-calls': 'tool_calls',
  error: 'stop',
  interrupted: 'stop',
  other: 'stop'
}

const StreamOptionsSchema = z.object({ stream_options: z.object({ include_usage: z.literal(true) }) })

const usageFields = (usage: CanonicalUsage): JSONObject => {
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  return {
    prompt_tokens: prompt,
    completion_tokens: usage.outputTokens,
    total_tokens: prompt + usage.outputTokens,
    prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
    completion_tokens_details: { reasoning_tokens: usage.reasoningTokens }
  }
}

const toMessage = ({ content }: CanonicalChatResponse): JSONObject => {
  const text = content
    .flatMap((part) => {
      if (part.type === 'text') return [part.text]
      return part.type === 'file' ? [fileAsMarkdown(part)] : []
    })
    .join('')
  const reasoning = content.flatMap((part) => (part.type === 'reasoning' ? [part.text] : [])).join('\n\n')
  const calls = content.filter(isClientToolCall).map(({ toolCallId, toolName, input }) => ({
    id: normalizeToolCallId(toolCallId),
    type: 'function',
    function: { name: toolName, arguments: input.length === 0 ? '{}' : input }
  }))
  return {
    role: 'assistant',
    content: text.length === 0 ? null : text,
    refusal: null,
    ...(reasoning.length > 0 && { reasoning_content: reasoning }),
    ...(calls.length > 0 && { tool_calls: calls })
  }
}

const chunkOf = ({ id, model, createdAtMs }: EncodeContext, choices: JSONObject[], usage?: JSONObject): SseFrame => ({
  data: {
    id: `chatcmpl-${id}`,
    object: 'chat.completion.chunk',
    created: toSeconds(createdAtMs),
    model,
    choices,
    ...(usage !== undefined && { usage })
  }
})

const choice = (delta: JSONObject, finish: string | null = null): JSONObject => ({
  index: 0,
  delta,
  logprobs: null,
  finish_reason: finish
})

/** What one block event adds to the message; null when it adds nothing. */
const deltaOf = (event: BlockEvent, toolIndex: number): JSONObject | null => {
  if (event.type === 'part') return event.part.type === 'file' ? { content: fileAsMarkdown(event.part) } : null
  if (event.type === 'start' && event.block.kind === 'tool') {
    const { toolCallId: id, toolName: name } = event.block
    return { tool_calls: [{ index: toolIndex, id, type: 'function', function: { name, arguments: '' } }] }
  }
  if (event.type === 'end' && event.block.kind === 'tool' && event.block.text.length === 0) {
    return { tool_calls: [{ index: toolIndex, function: { arguments: '{}' } }] }
  }
  if (event.type !== 'delta') return null
  if (event.block.kind === 'text') return { content: event.delta }
  return event.block.kind === 'reasoning'
    ? { reasoning_content: event.delta }
    : { tool_calls: [{ index: toolIndex, function: { arguments: event.delta } }] }
}

const finishFrames = (event: Extract<BlockEvent, { type: 'finish' }>, context: EncodeContext): SseFrame[] => {
  if (event.finish === 'interrupted' || event.finish === 'error') {
    const error = new GatewayError('upstream_error', 'The upstream stream was interrupted.')
    return [{ data: errorBody(error, context.path) }]
  }
  return [
    chunkOf(context, [choice({}, FINISH_REASONS[event.finish])]),
    ...(StreamOptionsSchema.safeParse(context.body).success ? [chunkOf(context, [], usageFields(event.usage))] : []),
    { data: '[DONE]' }
  ]
}

export const openaiChatEncoder: ChatEncoder = {
  encodeResponse: (response, { id, model, createdAtMs }) => {
    const finish = finishOf(response.finishReason, response.content.some(isClientToolCall))
    return {
      id: `chatcmpl-${id}`,
      object: 'chat.completion',
      created: toSeconds(createdAtMs),
      model,
      choices: [{ index: 0, message: toMessage(response), logprobs: null, finish_reason: FINISH_REASONS[finish] }],
      usage: usageFields(response.usage)
    }
  },

  encodeStream: async function* (events, context) {
    const state = { toolIndex: -1 }
    yield chunkOf(context, [choice({ role: 'assistant', content: '' })])
    for await (const event of toBlocks(events)) {
      if (event.type === 'start' && event.block.kind === 'tool') state.toolIndex += 1
      if (event.type === 'error') {
        // No [DONE]: that would tell the client the answer is complete.
        yield { data: errorBody(event.error, context.path) }
      } else if (event.type === 'finish') {
        yield* finishFrames(event, context)
      } else {
        const delta = deltaOf(event, state.toolIndex)
        if (delta !== null) yield chunkOf(context, [choice(delta)])
      }
    }
  }
}
