/** OpenAI Responses, response side: the response object, or its events. */
import { z } from 'zod'
import { errorBody } from '@/core/error-response'
import { type CanonicalChatResponse, type CanonicalFinishReason, type CanonicalUsage, GatewayError } from '@/core/ir'
import { type Block, type BlockEvent, toBlocks } from './blocks'
import { signatureOf } from './reasoning'
import {
  type ChatEncoder,
  type EncodeContext,
  fileAsBase64,
  fileAsMarkdown,
  finishOf,
  isClientToolCall,
  isRecord,
  JsonObjectSchema,
  listOf,
  normalizeToolCallId,
  parseToolInput,
  type SseFrame,
  toSeconds
} from './shared'

type Item = Record<string, unknown>

const CustomToolsSchema = z.object({ tools: listOf(JsonObjectSchema) })

/** Tools the client declared as custom, which were sent on as functions. */
const customToolNames = (body: unknown): ReadonlySet<string> => {
  const parsed = CustomToolsSchema.safeParse(body)
  const tools = parsed.success ? parsed.data.tools : []
  return new Set(tools.flatMap(({ type, name }) => (type === 'custom' && typeof name === 'string' ? [name] : [])))
}

const customInput = (input: string): string => {
  const { input: text } = parseToolInput(input)
  return typeof text === 'string' ? text : input
}

// ---------------------------------------------------------------- items

const textPart = (text: string): Item => ({ type: 'output_text', text, annotations: [], logprobs: [] })

const messageItem = (id: string, text: string | null): Item => ({
  id: `msg_${id}`,
  type: 'message',
  role: 'assistant',
  status: text === null ? 'in_progress' : 'completed',
  content: text === null ? [] : [textPart(text)]
})

const reasoningItem = (id: string, text: string, signature: string | undefined): Item => ({
  id: `rs_${id}`,
  type: 'reasoning',
  summary: text.length === 0 ? [] : [{ type: 'summary_text', text }],
  encrypted_content: signature === undefined ? null : signature
})

interface Call {
  id: string
  callId: string
  name: string
  /** null while it is still being written. */
  input: string | null
  isCustom: boolean
}

const callItem = ({ id, callId, name, input, isCustom }: Call): Item => {
  const status = input === null ? 'in_progress' : 'completed'
  const text = input === null ? '' : input
  if (isCustom) {
    return { id: `ctc_${id}`, type: 'custom_tool_call', status, call_id: callId, name, input: customInput(text) }
  }
  const args = input !== null && input.length === 0 ? '{}' : text
  return { id: `fc_${id}`, type: 'function_call', status, call_id: callId, name, arguments: args }
}

type FilePart = Extract<CanonicalChatResponse['content'][number], { type: 'file' }>

const fileItem = (id: string, file: FilePart): Item => {
  const base64 = fileAsBase64(file)
  return base64 !== undefined && file.mediaType.startsWith('image/')
    ? { id: `ig_${id}`, type: 'image_generation_call', status: 'completed', result: base64 }
    : messageItem(id, fileAsMarkdown(file))
}

const outputItems = (response: CanonicalChatResponse, { id, body }: EncodeContext): Item[] => {
  const custom = customToolNames(body)
  return response.content.flatMap((part, index): Item[] => {
    const itemId = `${id}_${index}`
    if (part.type === 'text') return part.text.length === 0 ? [] : [messageItem(itemId, part.text)]
    if (part.type === 'reasoning') {
      return [reasoningItem(itemId, part.text, signatureOf(part.providerMetadata, 'openai'))]
    }
    if (part.type === 'file') return [fileItem(itemId, part)]
    if (!isClientToolCall(part)) return []
    const { toolCallId, toolName: name, input } = part
    return [callItem({ id: itemId, callId: normalizeToolCallId(toolCallId), name, input, isCustom: custom.has(name) })]
  })
}

// ------------------------------------------------------------- response

const usageFields = (usage: CanonicalUsage): Item => {
  const input = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: usage.cacheReadTokens },
    output_tokens: usage.outputTokens,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
    total_tokens: input + usage.outputTokens
  }
}

const INCOMPLETE: Partial<Record<CanonicalFinishReason['unified'], string>> = {
  length: 'max_output_tokens',
  'content-filter': 'content_filter'
}

/** The fields a response repeats from its request, with OpenAI's defaults. */
const ECHOED: Item = {
  instructions: null,
  max_output_tokens: null,
  max_tool_calls: null,
  metadata: {},
  parallel_tool_calls: true,
  temperature: null,
  tool_choice: 'auto',
  tools: [],
  top_p: null,
  truncation: 'disabled'
}

const echoed = (body: unknown): Item => {
  const sent = isRecord(body) ? body : {}
  return Object.fromEntries(
    Object.entries(ECHOED).map(([key, initial]) => {
      const value = sent[key]
      return [key, value === undefined || value === null ? initial : value]
    })
  )
}

interface Outcome {
  status: 'in_progress' | 'completed' | 'incomplete' | 'failed'
  output: Item[]
  incompleteReason?: string
  error?: Item
  usage?: Item
}

const responseObject = ({ id, model, createdAtMs, body }: EncodeContext, outcome: Outcome): Item => ({
  id: `resp_${id}`,
  object: 'response',
  created_at: toSeconds(createdAtMs),
  status: outcome.status,
  error: outcome.error === undefined ? null : outcome.error,
  incomplete_details: outcome.incompleteReason === undefined ? null : { reason: outcome.incompleteReason },
  ...echoed(body),
  model,
  output: outcome.output,
  previous_response_id: null,
  store: false,
  usage: outcome.usage === undefined ? null : outcome.usage
})

const finished = (finish: CanonicalFinishReason['unified'], usage: CanonicalUsage, output: Item[]): Outcome => {
  const incompleteReason = INCOMPLETE[finish]
  return {
    status: incompleteReason === undefined ? 'completed' : 'incomplete',
    output,
    incompleteReason,
    usage: usageFields(usage)
  }
}

// --------------------------------------------------------------- events

type Event = Item & { type: string }

interface Position {
  itemId: string
  index: number
  custom: ReadonlySet<string>
}

const wireId = (block: Block, { itemId, custom }: Position): string => {
  if (block.kind === 'text') return `msg_${itemId}`
  if (block.kind === 'reasoning') return `rs_${itemId}`
  return `${custom.has(block.toolName) ? 'ctc' : 'fc'}_${itemId}`
}

const itemOf = (block: Block, { itemId, custom }: Position, isDone: boolean): Item => {
  if (block.kind === 'text') return messageItem(itemId, isDone ? block.text : null)
  if (block.kind === 'reasoning') {
    return isDone
      ? reasoningItem(itemId, block.text, signatureOf(block.metadata, 'openai'))
      : reasoningItem(itemId, '', undefined)
  }
  const { toolCallId: callId, toolName: name } = block
  return callItem({ id: itemId, callId, name, input: isDone ? block.text : null, isCustom: custom.has(name) })
}

const startEvents = (block: Block, at: Position): Event[] => {
  const where = { item_id: wireId(block, at), output_index: at.index }
  const added = { type: 'response.output_item.added', output_index: at.index, item: itemOf(block, at, false) }
  if (block.kind === 'text') {
    return [added, { type: 'response.content_part.added', ...where, content_index: 0, part: textPart('') }]
  }
  if (block.kind === 'tool' || block.text.length === 0) return [added]
  const part = { type: 'summary_text', text: '' }
  return [added, { type: 'response.reasoning_summary_part.added', ...where, summary_index: 0, part }]
}

const deltaEvents = (block: Block, delta: string, at: Position): Event[] => {
  const where = { item_id: wireId(block, at), output_index: at.index }
  if (block.kind === 'text') {
    return [{ type: 'response.output_text.delta', ...where, content_index: 0, delta, logprobs: [] }]
  }
  if (block.kind === 'reasoning') {
    return [{ type: 'response.reasoning_summary_text.delta', ...where, summary_index: 0, delta }]
  }
  // A custom tool's text sits inside JSON until the call is complete.
  if (at.custom.has(block.toolName)) return []
  return [{ type: 'response.function_call_arguments.delta', ...where, delta }]
}

const endEvents = (block: Block, at: Position): Event[] => {
  const where = { item_id: wireId(block, at), output_index: at.index }
  const { text } = block
  const done = { type: 'response.output_item.done', output_index: at.index, item: itemOf(block, at, true) }
  if (block.kind === 'text') {
    return [
      { type: 'response.output_text.done', ...where, content_index: 0, text, logprobs: [] },
      { type: 'response.content_part.done', ...where, content_index: 0, part: textPart(text) },
      done
    ]
  }
  if (block.kind === 'reasoning') {
    const part = { type: 'summary_text', text }
    const summary = [
      { type: 'response.reasoning_summary_text.done', ...where, summary_index: 0, text },
      { type: 'response.reasoning_summary_part.done', ...where, summary_index: 0, part }
    ]
    return [...(text.length === 0 ? [] : summary), done]
  }
  if (at.custom.has(block.toolName)) {
    const input = customInput(text)
    return [
      { type: 'response.custom_tool_call_input.delta', ...where, delta: input },
      { type: 'response.custom_tool_call_input.done', ...where, input },
      done
    ]
  }
  const args = text.length === 0 ? '{}' : text
  return [{ type: 'response.function_call_arguments.done', ...where, name: block.toolName, arguments: args }, done]
}

const failedEvent = (error: GatewayError, output: Item[], context: EncodeContext): Event => {
  const { error: detail } = errorBody(error, context.path)
  const { code, message } = isRecord(detail) ? detail : {}
  const response = responseObject(context, { status: 'failed', output, error: { code, message } })
  return { type: 'response.failed', response }
}

const createEventWriter = (context: EncodeContext) => {
  const output: Item[] = []
  const custom = customToolNames(context.body)

  return (event: BlockEvent): Event[] => {
    const at: Position = { itemId: `${context.id}_${output.length}`, index: output.length, custom }
    switch (event.type) {
      case 'start':
        return startEvents(event.block, at)
      case 'delta':
        return deltaEvents(event.block, event.delta, at)
      case 'end':
        output.push(itemOf(event.block, at, true))
        return endEvents(event.block, at)
      case 'part': {
        if (event.part.type !== 'file') return []
        const item = fileItem(at.itemId, event.part)
        output.push(item)
        return [
          { type: 'response.output_item.added', output_index: at.index, item },
          { type: 'response.output_item.done', output_index: at.index, item }
        ]
      }
      case 'finish': {
        if (event.finish === 'interrupted' || event.finish === 'error') {
          const error = new GatewayError('upstream_error', 'The upstream stream was interrupted.')
          return [failedEvent(error, output, context)]
        }
        const outcome = finished(event.finish, event.usage, output)
        return [{ type: `response.${outcome.status}`, response: responseObject(context, outcome) }]
      }
      case 'error':
        return [failedEvent(event.error, output, context)]
    }
  }
}

export const openaiResponsesEncoder: ChatEncoder = {
  encodeResponse: (response, context) => {
    const finish = finishOf(response.finishReason, response.content.some(isClientToolCall))
    return responseObject(context, finished(finish, response.usage, outputItems(response, context)))
  },

  encodeStream: async function* (events, context) {
    const state = { sequence: 0 }
    const numbered = (event: Event): SseFrame => {
      const data = { ...event, sequence_number: state.sequence }
      state.sequence += 1
      return { event: event.type, data }
    }
    const response = responseObject(context, { status: 'in_progress', output: [] })
    yield numbered({ type: 'response.created', response })
    yield numbered({ type: 'response.in_progress', response })
    const write = createEventWriter(context)
    for await (const event of toBlocks(events)) {
      for (const wireEvent of write(event)) yield numbered(wireEvent)
    }
  }
}
