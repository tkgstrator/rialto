/**
 * OpenAI Responses: `POST /v1/responses`, request side.
 *
 * Rialto keeps no conversations, and one request may be answered by a
 * different account than the last. Anything that refers to state stored at
 * OpenAI is therefore refused; clients send the whole input instead.
 */
import { z } from 'zod'
import {
  type CanonicalChatRequest,
  type CanonicalContentPart,
  type CanonicalMessage,
  type CanonicalTool,
  type CanonicalToolChoice,
  GatewayError
} from '@/core/ir'
import { optionsFromSignature } from './reasoning'
import {
  camelKeys,
  createToolNames,
  EffortSchema,
  FlagSchema,
  filePartFromUrl,
  isRecord,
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

export { openaiResponsesEncoder } from './openai-responses-encode'

const PartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('input_text'), text: TextSchema }),
  z.object({ type: z.literal('output_text'), text: TextSchema }),
  z.object({ type: z.literal('refusal'), refusal: TextSchema }),
  z.object({
    type: z.literal('input_image'),
    image_url: NameSchema.nullish(),
    file_id: NameSchema.nullish(),
    detail: NameSchema.nullish()
  }),
  z.object({
    type: z.literal('input_file'),
    file_data: NameSchema.nullish(),
    file_url: NameSchema.nullish(),
    file_id: NameSchema.nullish(),
    filename: NameSchema.nullish()
  })
])
type Part = z.infer<typeof PartSchema>
const ContentSchema = z.union([TextSchema, z.array(PartSchema)])

const SummarySchema = z.object({ text: TextSchema })
const ItemSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message'),
    role: z.enum(['user', 'assistant', 'system', 'developer']),
    content: ContentSchema
  }),
  z.object({ type: z.literal('function_call'), call_id: NameSchema, name: NameSchema, arguments: TextSchema }),
  z.object({ type: z.literal('function_call_output'), call_id: NameSchema, output: ContentSchema }),
  z.object({ type: z.literal('custom_tool_call'), call_id: NameSchema, name: NameSchema, input: TextSchema }),
  z.object({ type: z.literal('custom_tool_call_output'), call_id: NameSchema, output: ContentSchema }),
  z.object({
    type: z.literal('reasoning'),
    summary: listOf(SummarySchema),
    encrypted_content: TextSchema.nullish()
  }),
  // What the vendor searched for on an earlier turn; the answer has it.
  z.object({ type: z.literal('web_search_call') })
])
type Item = z.infer<typeof ItemSchema>

/** A message may leave out its type. */
const withItemType = (item: unknown): unknown =>
  isRecord(item) && item.type === undefined ? { ...item, type: 'message' } : item

const ToolSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('function'),
    name: NameSchema,
    description: TextSchema.nullish(),
    parameters: JsonSchemaSchema.nullish(),
    strict: FlagSchema.nullish()
  }),
  z.object({
    type: z.literal('custom'),
    name: NameSchema,
    description: TextSchema.nullish(),
    format: z.object({ type: NameSchema, syntax: NameSchema.optional(), definition: TextSchema.optional() }).nullish()
  }),
  z.looseObject({ type: z.literal('web_search') }),
  z.looseObject({ type: z.literal('web_search_preview') })
])

const ToolChoiceSchema = z.union([
  z.enum(['auto', 'none', 'required']),
  z.object({ type: z.enum(['function', 'custom']), name: NameSchema })
])

const FormatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({
    type: z.literal('json_schema'),
    name: NameSchema,
    description: TextSchema.nullish(),
    schema: JsonSchemaSchema,
    strict: FlagSchema.nullish()
  })
])

const ResponsesSchema = z.object({
  model: NameSchema,
  input: z.union([TextSchema, z.array(z.preprocess(withItemType, ItemSchema))]),
  instructions: TextSchema.nullish(),
  stream: z.boolean().nullish(),
  tools: listOf(ToolSchema),
  tool_choice: ToolChoiceSchema.nullish(),
  parallel_tool_calls: FlagSchema.nullish(),
  max_tool_calls: z.number().int().positive().nullish(),
  reasoning: z.object({ effort: EffortSchema.nullish(), summary: NameSchema.nullish() }).nullish(),
  text: z.object({ format: FormatSchema.nullish(), verbosity: z.enum(['low', 'medium', 'high']).nullish() }).nullish(),
  max_output_tokens: z.number().int().positive().nullish(),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  user: NameSchema.nullish(),
  prompt_cache_key: NameSchema.nullish(),
  safety_identifier: NameSchema.nullish(),
  service_tier: z.enum(['auto', 'default', 'flex', 'priority', 'fast']).nullish()
})

/** Settings that only work where the conversation is stored. */
const STATEFUL_FIELDS = ['previous_response_id', 'conversation', 'prompt', 'background'] as const

const refuseStoredState = (body: unknown): void => {
  if (!isRecord(body)) return
  const used = STATEFUL_FIELDS.find((name) => ![undefined, null, false].some((unset) => unset === body[name]))
  if (used === undefined) return
  throw new GatewayError(
    'invalid_request',
    `${used} is not supported: Rialto stores no responses. Send the full conversation in input.`
  )
}

// ------------------------------------------------------------- messages

const contentPart = (part: Part) => {
  switch (part.type) {
    case 'input_text':
    case 'output_text':
      return { type: 'text' as const, text: part.text }
    case 'refusal':
      return { type: 'text' as const, text: part.refusal }
    case 'input_image': {
      const providerOptions = optionsFor('openai', { imageDetail: optional(part.detail) })
      if (typeof part.image_url === 'string') {
        return { ...filePartFromUrl(part.image_url, 'image/*'), providerOptions }
      }
      return { ...storedFile(part.file_id, 'image/*'), providerOptions }
    }
    case 'input_file': {
      const { file_data: data, file_url: url } = part
      const filename = optional(part.filename)
      if (typeof data === 'string') {
        const inline = data.startsWith('data:') ? data : `data:application/pdf;base64,${data}`
        return { ...filePartFromUrl(inline, 'application/pdf'), filename }
      }
      if (typeof url === 'string') return { ...filePartFromUrl(url, 'application/pdf'), filename }
      return { ...storedFile(part.file_id, 'application/pdf'), filename }
    }
  }
}

const storedFile = (id: string | null | undefined, mediaType: string) => {
  if (typeof id !== 'string') throw new GatewayError('invalid_request', 'A file needs its data, a URL or a file_id.')
  return { type: 'file' as const, mediaType, data: { type: 'reference' as const, reference: { openai: id } } }
}

const contentParts = (content: z.infer<typeof ContentSchema>) =>
  typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content.map(contentPart)

const plainText = (content: z.infer<typeof ContentSchema>): string =>
  contentParts(content)
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')

type ToolOutput = Extract<CanonicalContentPart, { type: 'tool-result' }>['output']

const toolOutput = (output: z.infer<typeof ContentSchema>): ToolOutput =>
  typeof output === 'string' ? { type: 'text', value: output } : { type: 'content', value: contentParts(output) }

const toMessage = (item: Item, names: ReturnType<typeof createToolNames>): CanonicalMessage[] => {
  switch (item.type) {
    case 'message':
      if (item.role === 'system' || item.role === 'developer') {
        return [{ role: 'system', content: plainText(item.content) }]
      }
      return item.role === 'user'
        ? [{ role: 'user', content: contentParts(item.content) }]
        : [{ role: 'assistant', content: contentParts(item.content) }]
    case 'reasoning':
      return [
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: item.summary.map(({ text }) => text).join('\n\n'),
              // Without the item's id: that would make OpenAI look it up
              // among stored responses, where it is not.
              providerOptions: optionsFromSignature(item.encrypted_content, 'openai')
            }
          ]
        }
      ]
    case 'function_call':
    case 'custom_tool_call': {
      const input = item.type === 'function_call' ? parseToolInput(item.arguments) : { input: item.input }
      const toolCallId = names.remember(item.call_id, item.name)
      return [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: item.name, input }] }]
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const toolName = names.nameOf(item.call_id)
      const toolCallId = names.remember(item.call_id, toolName)
      return [
        { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName, output: toolOutput(item.output) }] }
      ]
    }
    case 'web_search_call':
      return []
  }
}

// ---------------------------------------------------------------- tools

/**
 * A custom tool takes free text. Only OpenAI has those, so every vendor is
 * given a function with one text argument, and the encoder turns the call
 * back. A grammar cannot be enforced that way; the model is told it.
 */
const customTool = (tool: Extract<z.infer<typeof ToolSchema>, { type: 'custom' }>): CanonicalTool => {
  const definition = tool.format?.definition
  const grammar =
    definition === undefined ? [] : [`The input must match this ${tool.format?.syntax} grammar:\n${definition}`]
  const description = [optional(tool.description), ...grammar].filter((text) => text !== undefined).join('\n\n')
  return {
    type: 'function',
    name: tool.name,
    description,
    inputSchema: {
      type: 'object',
      properties: { input: { type: 'string', description: 'The raw input of the tool.' } },
      required: ['input'],
      additionalProperties: false
    }
  }
}

const toTool = (tool: z.infer<typeof ToolSchema>): CanonicalTool => {
  if (tool.type === 'custom') return customTool(tool)
  if (tool.type === 'function') {
    const { name, parameters } = tool
    return {
      type: 'function',
      name,
      description: optional(tool.description),
      inputSchema: parameters === undefined || parameters === null ? { type: 'object', properties: {} } : parameters,
      strict: optional(tool.strict)
    }
  }
  const { type, ...settings } = tool
  const args = camelKeys(settings)
  return { type: 'provider', id: `openai.${type}`, name: 'web_search', args: isRecord(args) ? args : {} }
}

const toToolChoice = (choice: z.infer<typeof ToolChoiceSchema> | null | undefined): CanonicalToolChoice | undefined => {
  if (choice === undefined || choice === null) return undefined
  return typeof choice === 'string' ? { type: choice } : { type: 'tool', toolName: choice.name }
}

const toResponseFormat = (
  format: z.infer<typeof FormatSchema> | null | undefined
): CanonicalChatRequest['responseFormat'] => {
  if (format === undefined || format === null) return undefined
  if (format.type === 'text') return { type: 'text' }
  if (format.type === 'json_object') return { type: 'json' }
  return { type: 'json', name: format.name, description: optional(format.description), schema: format.schema }
}

// -------------------------------------------------------------- request

export const decodeOpenAIResponsesRequest = (body: unknown): CanonicalChatRequest => {
  refuseStoredState(body)
  const parsed = parseBody(ResponsesSchema, body)
  const names = createToolNames()
  const { input, instructions, reasoning, text } = parsed
  const items: Item[] = typeof input === 'string' ? [{ type: 'message', role: 'user', content: input }] : input
  const system: CanonicalMessage[] =
    typeof instructions === 'string' && instructions.length > 0 ? [{ role: 'system', content: instructions }] : []
  const parallelToolCalls = optional(parsed.parallel_tool_calls)
  const format = text?.format
  return {
    surface: 'openai-responses',
    model: parsed.model,
    stream: parsed.stream === true,
    messages: [...system, ...mergeTurns(items.flatMap((item) => toMessage(item, names)))],
    tools: parsed.tools.length === 0 ? undefined : parsed.tools.map(toTool),
    toolChoice: toToolChoice(parsed.tool_choice),
    maxToolCalls: optional(parsed.max_tool_calls),
    maxOutputTokens: optional(parsed.max_output_tokens),
    temperature: optional(parsed.temperature),
    topP: optional(parsed.top_p),
    reasoning: optional(reasoning?.effort),
    responseFormat: toResponseFormat(format),
    providerOptions: {
      ...optionsFor('openai', {
        parallelToolCalls,
        reasoningSummary: optional(reasoning?.summary),
        textVerbosity: optional(text?.verbosity),
        strictJsonSchema: format?.type === 'json_schema' ? format.strict === true : undefined,
        user: optional(parsed.user),
        promptCacheKey: optional(parsed.prompt_cache_key),
        safetyIdentifier: optional(parsed.safety_identifier),
        serviceTier: optional(parsed.service_tier)
      }),
      ...optionsFor('anthropic', { disableParallelToolUse: parallelToolCalls === false ? true : undefined })
    }
  }
}
