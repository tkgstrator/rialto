/** OpenAI Chat Completions: `POST /v1/chat/completions`, request side. */
import { z } from 'zod'
import {
  type CanonicalChatRequest,
  type CanonicalMessage,
  type CanonicalTool,
  type CanonicalToolChoice,
  GatewayError
} from '@/core/ir'
import {
  createToolNames,
  EffortSchema,
  FlagSchema,
  filePartFromUrl,
  JsonSchemaSchema,
  listOf,
  mergeTurns,
  NameSchema,
  optional,
  optionsFor,
  parseBody,
  parseToolInput,
  TextSchema
} from './shared'

export { openaiChatEncoder } from './openai-chat-encode'

const TextPartSchema = z.object({ type: z.literal('text'), text: TextSchema })
const UserPartSchema = z.discriminatedUnion('type', [
  TextPartSchema,
  z.object({
    type: z.literal('image_url'),
    image_url: z.object({ url: NameSchema, detail: NameSchema.nullish() })
  }),
  z.object({
    type: z.literal('input_audio'),
    input_audio: z.object({ data: NameSchema, format: z.enum(['wav', 'mp3']) })
  }),
  z.object({
    type: z.literal('file'),
    file: z.object({ file_data: NameSchema.nullish(), file_id: NameSchema.nullish(), filename: NameSchema.nullish() })
  })
])
const AssistantPartSchema = z.discriminatedUnion('type', [
  TextPartSchema,
  z.object({ type: z.literal('refusal'), refusal: TextSchema })
])
const TextContentSchema = z.union([TextSchema, z.array(TextPartSchema)])

const MessageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('system'), content: TextContentSchema }),
  z.object({ role: z.literal('developer'), content: TextContentSchema }),
  z.object({ role: z.literal('user'), content: z.union([TextSchema, z.array(UserPartSchema)]) }),
  z.object({
    role: z.literal('assistant'),
    content: z.union([TextSchema, listOf(AssistantPartSchema)]),
    // Not OpenAI's, but what compatible servers and their clients use.
    reasoning_content: TextSchema.nullish(),
    tool_calls: listOf(
      z.object({
        id: NameSchema,
        type: z.literal('function').default('function'),
        function: z.object({ name: NameSchema, arguments: TextSchema })
      })
    )
  }),
  z.object({ role: z.literal('tool'), tool_call_id: NameSchema, content: TextContentSchema })
])
type Message = z.infer<typeof MessageSchema>

const ToolSchema = z.object({
  type: z.literal('function', 'only function tools are supported'),
  function: z.object({
    name: NameSchema,
    description: TextSchema.nullish(),
    parameters: JsonSchemaSchema.nullish(),
    strict: FlagSchema.nullish()
  })
})

const ToolChoiceSchema = z.union([
  z.enum(['auto', 'none', 'required']),
  z.object({ type: z.literal('function'), function: z.object({ name: NameSchema }) })
])

const ResponseFormatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({
    type: z.literal('json_schema'),
    json_schema: z.object({
      name: NameSchema,
      description: TextSchema.nullish(),
      schema: JsonSchemaSchema.nullish(),
      strict: FlagSchema.nullish()
    })
  })
])

const ChatSchema = z.object({
  model: NameSchema,
  messages: z.array(MessageSchema).nonempty(),
  stream: z.boolean().nullish(),
  tools: listOf(ToolSchema),
  tool_choice: ToolChoiceSchema.nullish(),
  parallel_tool_calls: FlagSchema.nullish(),
  reasoning_effort: EffortSchema.nullish(),
  verbosity: z.enum(['low', 'medium', 'high']).nullish(),
  response_format: ResponseFormatSchema.nullish(),
  max_completion_tokens: z.number().int().positive().nullish(),
  max_tokens: z.number().int().positive().nullish(),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  presence_penalty: z.number().nullish(),
  frequency_penalty: z.number().nullish(),
  seed: z.number().int().nullish(),
  stop: z.union([NameSchema, listOf(NameSchema)]),
  n: z.number().int().nullish(),
  user: NameSchema.nullish(),
  prompt_cache_key: NameSchema.nullish(),
  service_tier: z.enum(['auto', 'default', 'flex', 'priority']).nullish()
})

// ------------------------------------------------------------- messages

type UserPart = Extract<CanonicalMessage, { role: 'user' }>['content'][number]

const AUDIO_TYPES = { wav: 'audio/wav', mp3: 'audio/mpeg' } as const

const userPart = (part: z.infer<typeof UserPartSchema>): UserPart => {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text }
    case 'image_url': {
      const { url, detail } = part.image_url
      return {
        ...filePartFromUrl(url, 'image/*'),
        providerOptions: optionsFor('openai', { imageDetail: optional(detail) })
      }
    }
    case 'input_audio': {
      const { data, format } = part.input_audio
      return { type: 'file', mediaType: AUDIO_TYPES[format], data: { type: 'data', data } }
    }
    case 'file': {
      const { file_data: data, file_id: id, filename } = part.file
      if (typeof data === 'string') {
        // Sent either as a data: URL or as bare base64.
        const url = data.startsWith('data:') ? data : `data:application/pdf;base64,${data}`
        return { ...filePartFromUrl(url, 'application/pdf'), filename: optional(filename) }
      }
      if (typeof id !== 'string') throw new GatewayError('invalid_request', 'A file part needs file_data or file_id.')
      return { type: 'file', mediaType: 'application/pdf', data: { type: 'reference', reference: { openai: id } } }
    }
  }
}

const plainText = (content: z.infer<typeof TextContentSchema>): string =>
  typeof content === 'string' ? content : content.map((part) => part.text).join('\n')

const toMessage = (message: Message, names: ReturnType<typeof createToolNames>): CanonicalMessage => {
  switch (message.role) {
    case 'system':
    case 'developer':
      return { role: 'system', content: plainText(message.content) }
    case 'user': {
      const { content } = message
      return {
        role: 'user',
        content: typeof content === 'string' ? [{ type: 'text', text: content }] : content.map(userPart)
      }
    }
    case 'assistant': {
      const { content, reasoning_content: reasoning, tool_calls: calls } = message
      const texts =
        typeof content === 'string'
          ? [content]
          : content.map((part) => (part.type === 'text' ? part.text : part.refusal))
      return {
        role: 'assistant',
        content: [
          ...(typeof reasoning === 'string' && reasoning.length > 0
            ? [{ type: 'reasoning' as const, text: reasoning }]
            : []),
          ...texts.filter((text) => text.length > 0).map((text) => ({ type: 'text' as const, text })),
          ...calls.map(({ id, function: { name, arguments: input } }) => ({
            type: 'tool-call' as const,
            toolCallId: names.remember(id, name),
            toolName: name,
            input: parseToolInput(input)
          }))
        ]
      }
    }
    case 'tool': {
      const toolName = names.nameOf(message.tool_call_id)
      const toolCallId = names.remember(message.tool_call_id, toolName)
      return {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId, toolName, output: { type: 'text', value: plainText(message.content) } }
        ]
      }
    }
  }
}

// ---------------------------------------------------------------- tools

const toTool = ({ function: tool }: z.infer<typeof ToolSchema>): CanonicalTool => ({
  type: 'function',
  name: tool.name,
  description: optional(tool.description),
  inputSchema:
    tool.parameters === undefined || tool.parameters === null ? { type: 'object', properties: {} } : tool.parameters,
  strict: optional(tool.strict)
})

const toToolChoice = (choice: z.infer<typeof ToolChoiceSchema> | null | undefined): CanonicalToolChoice | undefined => {
  if (choice === undefined || choice === null) return undefined
  return typeof choice === 'string' ? { type: choice } : { type: 'tool', toolName: choice.function.name }
}

const toResponseFormat = (
  format: z.infer<typeof ResponseFormatSchema> | null | undefined
): CanonicalChatRequest['responseFormat'] => {
  if (format === undefined || format === null) return undefined
  if (format.type === 'text') return { type: 'text' }
  if (format.type === 'json_object') return { type: 'json' }
  const { name, description, schema } = format.json_schema
  return { type: 'json', name, description: optional(description), schema: optional(schema) }
}

// -------------------------------------------------------------- request

export const decodeOpenAIChatRequest = (body: unknown): CanonicalChatRequest => {
  const parsed = parseBody(ChatSchema, body)
  if (typeof parsed.n === 'number' && parsed.n !== 1) {
    throw new GatewayError('invalid_request', 'n: only one choice per request is supported.')
  }
  const names = createToolNames()
  const stops = typeof parsed.stop === 'string' ? [parsed.stop] : parsed.stop
  const maxTokens = optional(parsed.max_completion_tokens)
  const format = parsed.response_format
  const parallelToolCalls = optional(parsed.parallel_tool_calls)
  return {
    surface: 'openai-chat',
    model: parsed.model,
    stream: parsed.stream === true,
    messages: mergeTurns(parsed.messages.map((message) => toMessage(message, names))),
    tools: parsed.tools.length === 0 ? undefined : parsed.tools.map(toTool),
    toolChoice: toToolChoice(parsed.tool_choice),
    maxOutputTokens: maxTokens === undefined ? optional(parsed.max_tokens) : maxTokens,
    temperature: optional(parsed.temperature),
    topP: optional(parsed.top_p),
    presencePenalty: optional(parsed.presence_penalty),
    frequencyPenalty: optional(parsed.frequency_penalty),
    seed: optional(parsed.seed),
    stopSequences: stops.length === 0 ? undefined : stops,
    reasoning: optional(parsed.reasoning_effort),
    responseFormat: toResponseFormat(format),
    providerOptions: {
      ...optionsFor('openai', {
        parallelToolCalls,
        textVerbosity: optional(parsed.verbosity),
        strictJsonSchema: format?.type === 'json_schema' ? format.json_schema.strict === true : undefined,
        user: optional(parsed.user),
        promptCacheKey: optional(parsed.prompt_cache_key),
        serviceTier: optional(parsed.service_tier)
      }),
      ...optionsFor('anthropic', { disableParallelToolUse: parallelToolCalls === false ? true : undefined })
    }
  }
}
