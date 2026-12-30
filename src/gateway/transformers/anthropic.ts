/** Anthropic Messages: `POST /v1/messages`, request side. */
import type { JSONObject, SharedV4ProviderOptions } from '@ai-sdk/provider'
import { z } from 'zod'
import {
  type CanonicalChatRequest,
  type CanonicalContentPart,
  type CanonicalMessage,
  type CanonicalTool,
  type CanonicalToolChoice,
  GatewayError
} from '@/core/ir'
import {
  type ContentBlock,
  type MediaBlock,
  MessagesSchema,
  PromptSchema,
  type ThinkingSchema,
  type ToolChoiceSchema,
  type ToolResultContentBlock,
  type ToolSchema
} from './anthropic-schema'
import { optionsFromSignature } from './reasoning'
import {
  camelKeys,
  createToolNames,
  filePartFromUrl,
  isRecord,
  JsonObjectSchema,
  mergeTurns,
  normalizeToolCallId,
  optional,
  optionsFor,
  parseBody
} from './shared'

export { anthropicEncoder } from './anthropic-encode'

// ------------------------------------------------------------- messages

const cacheOptions = (block: { cache_control?: JSONObject }): SharedV4ProviderOptions | undefined =>
  optionsFor('anthropic', { cacheControl: block.cache_control })

const mediaPart = (block: MediaBlock) => {
  if (block.type === 'text') {
    return { type: 'text' as const, text: block.text, providerOptions: cacheOptions(block) }
  }
  const { source } = block
  const isDocument = block.type === 'document'
  const fallbackType = isDocument ? 'application/pdf' : 'image/*'
  const providerOptions = optionsFor('anthropic', {
    cacheControl: block.cache_control,
    ...(isDocument && {
      title: optional(block.title),
      context: optional(block.context),
      citations: block.citations?.enabled === true ? { enabled: true } : undefined
    })
  })
  const filename = isDocument ? optional(block.title) : undefined
  const common = { type: 'file' as const, filename, providerOptions }
  switch (source.type) {
    case 'base64':
      return { ...common, mediaType: source.media_type, data: { type: 'data' as const, data: source.data } }
    case 'text':
      return { ...common, mediaType: 'text/plain', data: { type: 'text' as const, text: source.data } }
    case 'file':
      return {
        ...common,
        mediaType: fallbackType,
        data: { type: 'reference' as const, reference: { anthropic: source.file_id } }
      }
    case 'url':
      return { ...common, ...filePartFromUrl(source.url, fallbackType) }
  }
}

type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>
type ToolOutput = Extract<CanonicalContentPart, { type: 'tool-result' }>['output']

const toolResultPart = (block: ToolResultContentBlock): Extract<ToolOutput, { type: 'content' }>['value'][number] => {
  if (block.type === 'tool_reference') {
    return {
      type: 'custom' as const,
      providerOptions: {
        anthropic: {
          type: 'tool-reference',
          toolName: block.tool_name,
          ...(block.cache_control !== undefined && { cacheControl: block.cache_control })
        }
      }
    }
  }
  return mediaPart(block)
}

const toolOutput = ({ content, is_error }: ToolResultBlock): ToolOutput => {
  if (typeof content === 'string') return { type: is_error ? 'error-text' : 'text', value: content }
  const texts = content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
  // Only text can be marked as an error; with an image the parts matter more.
  if (texts.length === content.length && (is_error || content.length <= 1)) {
    return { type: is_error ? 'error-text' : 'text', value: texts.join('\n') }
  }
  return { type: 'content', value: content.map(toolResultPart) }
}

type ToolNames = ReturnType<typeof createToolNames>

const userTurn = (blocks: ContentBlock[], names: ToolNames): CanonicalMessage[] =>
  blocks.map((block): CanonicalMessage => {
    switch (block.type) {
      case 'text':
      case 'image':
      case 'document':
        return { role: 'user', content: [mediaPart(block)] }
      case 'tool_result':
        return {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: normalizeToolCallId(block.tool_use_id),
              toolName: names.nameOf(block.tool_use_id),
              output: toolOutput(block),
              providerOptions: cacheOptions(block)
            }
          ]
        }
      default:
        throw new GatewayError('invalid_request', `A user message cannot contain a ${block.type} block.`)
    }
  })

type AssistantPart = Extract<CanonicalMessage, { role: 'assistant' }>['content'][number]

const assistantPart = (block: ContentBlock, names: ToolNames): AssistantPart => {
  switch (block.type) {
    case 'text':
    case 'image':
    case 'document':
      return mediaPart(block)
    case 'thinking':
      return {
        type: 'reasoning',
        text: block.thinking,
        providerOptions: optionsFromSignature(block.signature, 'anthropic')
      }
    case 'redacted_thinking':
      return { type: 'reasoning', text: '', providerOptions: { anthropic: { redactedData: block.data } } }
    case 'tool_use':
      return {
        type: 'tool-call',
        toolCallId: names.remember(block.id, block.name),
        toolName: block.name,
        input: block.input,
        providerOptions: cacheOptions(block)
      }
    case 'server_tool_use':
      return {
        type: 'tool-call',
        toolCallId: names.remember(block.id, block.name),
        toolName: block.name,
        input: block.input,
        providerExecuted: true
      }
    case 'web_search_tool_result': {
      const failed = !Array.isArray(block.content)
      const value = JsonObjectSchema.or(z.array(JsonObjectSchema)).safeParse(camelKeys(block.content))
      return {
        type: 'tool-result',
        toolCallId: names.remember(block.tool_use_id, 'web_search'),
        toolName: 'web_search',
        output: { type: failed ? 'error-json' : 'json', value: value.success ? value.data : [] }
      }
    }
    case 'tool_result':
      throw new GatewayError('invalid_request', 'An assistant message cannot contain a tool_result block.')
  }
}

const systemMessages = (blocks: { text: string; cache_control?: JSONObject }[]): CanonicalMessage[] =>
  blocks
    .filter((block) => block.text.length > 0)
    .map((block) => ({ role: 'system', content: block.text, providerOptions: cacheOptions(block) }))

const toMessages = ({ system, messages }: z.infer<typeof PromptSchema>): CanonicalMessage[] => {
  const names = createToolNames()
  const turns = messages.flatMap(({ role, content }): CanonicalMessage[] => {
    const blocks: ContentBlock[] =
      typeof content === 'string' ? [{ type: 'text', text: content, cache_control: undefined }] : content
    if (role === 'user') return userTurn(blocks, names)
    if (role === 'assistant')
      return [{ role: 'assistant', content: blocks.map((block) => assistantPart(block, names)) }]
    return systemMessages(blocks.flatMap((block) => (block.type === 'text' ? [block] : [])))
  })
  return [...systemMessages(typeof system === 'string' ? [{ text: system }] : system), ...mergeTurns(turns)]
}

// ---------------------------------------------------------------- tools

// Defined by Anthropic but run by the client, or a search whose results can
// be passed back. Other tools Anthropic runs answer in blocks no other
// vendor has.
const TYPED_TOOL = /^(bash|text_editor|computer|memory|web_search)_\d{8}$/

const toTool = (tool: z.infer<typeof ToolSchema>): CanonicalTool => {
  const { type, name, description, input_schema, strict, cache_control, ...settings } = tool
  if (type === undefined || type === null || type === 'custom') {
    if (name === undefined || input_schema === undefined) {
      throw new GatewayError('invalid_request', 'tools: a custom tool needs a name and an input_schema.')
    }
    return {
      type: 'function',
      name,
      description,
      inputSchema: input_schema,
      strict,
      providerOptions: cacheOptions({ cache_control })
    }
  }
  if (name === undefined || !TYPED_TOOL.test(type)) {
    throw new GatewayError('invalid_request', `tools: Rialto cannot forward tools of type ${type}.`)
  }
  const args = camelKeys(settings)
  return { type: 'provider', id: `anthropic.${type}`, name, args: isRecord(args) ? args : {} }
}

const toToolChoice = (choice: z.infer<typeof ToolChoiceSchema> | null | undefined): CanonicalToolChoice | undefined => {
  if (choice === undefined || choice === null) return undefined
  if (choice.type === 'any') return { type: 'required' }
  return choice.type === 'tool' ? { type: 'tool', toolName: choice.name } : { type: choice.type }
}

// ------------------------------------------------------------ reasoning

type Effort = CanonicalChatRequest['reasoning']

/** The nearest effort for vendors that do not take a budget. */
const effortForBudget = (budget: number): Effort => {
  if (budget <= 4_096) return 'low'
  return budget <= 16_384 ? 'medium' : 'high'
}

const toReasoning = ({ thinking, output_config }: z.infer<typeof PromptSchema>): Effort => {
  if (thinking?.type === 'disabled') return 'none'
  const effort = optional(output_config?.effort)
  if (effort !== undefined) return effort
  return thinking?.type === 'enabled' ? effortForBudget(thinking.budget_tokens) : undefined
}

const thinkingOption = (thinking: z.infer<typeof ThinkingSchema> | null | undefined): JSONObject | undefined => {
  if (thinking === undefined || thinking === null) return undefined
  if (thinking.type === 'enabled') return { type: 'enabled', budgetTokens: thinking.budget_tokens }
  return thinking.type === 'adaptive' ? { type: 'adaptive', display: thinking.display } : { type: thinking.type }
}

const CONTEXT_EDITS: ReadonlySet<unknown> = new Set([
  'clear_tool_uses_20250919',
  'clear_thinking_20251015',
  'compact_20260112'
])

const contextManagement = (value: JSONObject | null | undefined): JSONObject | undefined => {
  if (!isRecord(value) || !Array.isArray(value.edits)) return undefined
  const edits = value.edits.filter((edit) => isRecord(edit) && CONTEXT_EDITS.has(edit.type)).map(camelKeys)
  const parsed = z.array(JsonObjectSchema).nonempty().safeParse(edits)
  return parsed.success ? { edits: parsed.data } : undefined
}

// -------------------------------------------------------------- request

export interface AnthropicRequestHeaders {
  /** The `anthropic-beta` header. */
  beta?: string
}

export const decodeAnthropicRequest = (body: unknown, headers: AnthropicRequestHeaders = {}): CanonicalChatRequest => {
  const parsed = parseBody(MessagesSchema, body)
  if (parsed.mcp_servers.length > 0) {
    throw new GatewayError('invalid_request', 'mcp_servers is not supported; connect the MCP server to the client.')
  }
  const { tool_choice: choice } = parsed
  const isSerial = choice !== undefined && choice !== null && 'disable_parallel_tool_use' in choice
  const disableParallelToolUse = isSerial ? choice.disable_parallel_tool_use : undefined
  const betas = headers.beta === undefined ? [] : headers.beta.split(',').map((beta) => beta.trim())
  const { output_config: output } = parsed
  return {
    surface: 'anthropic-messages',
    model: parsed.model,
    stream: parsed.stream,
    messages: toMessages(parsed),
    tools: parsed.tools.length === 0 ? undefined : parsed.tools.map(toTool),
    toolChoice: toToolChoice(choice),
    maxOutputTokens: parsed.max_tokens,
    temperature: optional(parsed.temperature),
    topP: optional(parsed.top_p),
    topK: optional(parsed.top_k),
    stopSequences: parsed.stop_sequences.length === 0 ? undefined : parsed.stop_sequences,
    reasoning: toReasoning(parsed),
    responseFormat:
      output?.format === undefined || output.format === null
        ? undefined
        : { type: 'json', schema: output.format.schema },
    providerOptions: {
      ...optionsFor('anthropic', {
        thinking: thinkingOption(parsed.thinking),
        effort: optional(output?.effort),
        disableParallelToolUse,
        cacheControl: parsed.cache_control,
        metadata: typeof parsed.metadata?.user_id === 'string' ? { userId: parsed.metadata.user_id } : undefined,
        serviceTier: optional(parsed.service_tier),
        speed: optional(parsed.speed),
        contextManagement: contextManagement(parsed.context_management),
        midConversationSystemMessages: parsed.messages.some(({ role }) => role === 'system') ? true : undefined,
        anthropicBeta: betas.length === 0 ? undefined : betas
      }),
      ...optionsFor('openai', { parallelToolCalls: disableParallelToolUse === true ? false : undefined })
    }
  }
}

/** `/v1/messages/count_tokens` takes the same prompt without the sampling. */
export const decodeAnthropicCountRequest = (body: unknown): CanonicalChatRequest => {
  const parsed = parseBody(PromptSchema, body)
  return {
    surface: 'anthropic-messages',
    model: parsed.model,
    stream: false,
    messages: toMessages(parsed),
    tools: parsed.tools.length === 0 ? undefined : parsed.tools.map(toTool)
  }
}
