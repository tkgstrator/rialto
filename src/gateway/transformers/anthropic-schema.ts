/** The body of an Anthropic Messages request. */
import { z } from 'zod'
import { FlagSchema, JsonObjectSchema, JsonSchemaSchema, listOf, NameSchema, optional, TextSchema } from './shared'

const CacheControlSchema = z
  .object({ type: z.literal('ephemeral'), ttl: z.enum(['5m', '1h']).optional() })
  .nullish()
  .transform(optional)
const cached = { cache_control: CacheControlSchema }

const TextBlockSchema = z.object({ type: z.literal('text'), text: TextSchema, ...cached })

const SourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('base64'), media_type: NameSchema, data: NameSchema }),
  z.object({ type: z.literal('url'), url: z.url() }),
  z.object({ type: z.literal('text'), data: TextSchema }),
  z.object({ type: z.literal('file'), file_id: NameSchema })
])
const ImageBlockSchema = z.object({ type: z.literal('image'), source: SourceSchema, ...cached })
const DocumentBlockSchema = z.object({
  type: z.literal('document'),
  source: SourceSchema,
  title: NameSchema.nullish(),
  context: NameSchema.nullish(),
  citations: z.object({ enabled: FlagSchema.optional() }).nullish(),
  ...cached
})

const ToolReferenceBlockSchema = z.object({
  type: z.literal('tool_reference'),
  tool_name: NameSchema,
  ...cached
})

export const MediaBlockSchema = z.discriminatedUnion('type', [TextBlockSchema, ImageBlockSchema, DocumentBlockSchema])

export const ToolResultContentBlockSchema = z.discriminatedUnion('type', [
  TextBlockSchema,
  ImageBlockSchema,
  DocumentBlockSchema,
  ToolReferenceBlockSchema
])

export const ContentBlockSchema = z.discriminatedUnion('type', [
  TextBlockSchema,
  ImageBlockSchema,
  DocumentBlockSchema,
  z.object({ type: z.literal('thinking'), thinking: TextSchema, signature: TextSchema.nullish() }),
  z.object({ type: z.literal('redacted_thinking'), data: NameSchema }),
  z.object({ type: z.literal('tool_use'), id: NameSchema, name: NameSchema, input: JsonObjectSchema, ...cached }),
  z.object({
    type: z.literal('tool_result'),
    tool_use_id: NameSchema,
    content: z.union([TextSchema, listOf(ToolResultContentBlockSchema)]),
    is_error: z.boolean().default(false),
    ...cached
  }),
  z.object({ type: z.literal('server_tool_use'), id: NameSchema, name: NameSchema, input: JsonObjectSchema }),
  z.object({
    type: z.literal('web_search_tool_result'),
    tool_use_id: NameSchema,
    // An object instead of a list when the search failed.
    content: z.union([z.array(JsonObjectSchema), JsonObjectSchema])
  })
])
export type ContentBlock = z.infer<typeof ContentBlockSchema>
export type MediaBlock = z.infer<typeof MediaBlockSchema>
export type ToolResultContentBlock = z.infer<typeof ToolResultContentBlockSchema>

export const ToolSchema = z.looseObject({
  type: NameSchema.nullish(),
  name: NameSchema.optional(),
  description: TextSchema.optional(),
  input_schema: JsonSchemaSchema.optional(),
  strict: FlagSchema.optional(),
  ...cached
})

const parallel = { disable_parallel_tool_use: FlagSchema.optional() }
export const ToolChoiceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auto'), ...parallel }),
  z.object({ type: z.literal('any'), ...parallel }),
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('tool'), name: NameSchema, ...parallel })
])

export const ThinkingSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('enabled'), budget_tokens: z.number().int().positive() }),
  z.object({
    type: z.literal('adaptive'),
    display: z.enum(['omitted', 'summarized', 'updates', 'titles']).nullish().transform(optional)
  }),
  z.object({ type: z.literal('disabled') }),
  z.object({ type: z.literal('between_tools') })
])

export const PromptSchema = z.object({
  model: NameSchema,
  system: z.union([TextSchema, listOf(TextBlockSchema)]),
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.union([TextSchema, z.array(ContentBlockSchema)])
      })
    )
    .nonempty(),
  tools: listOf(ToolSchema),
  tool_choice: ToolChoiceSchema.nullish(),
  thinking: ThinkingSchema.nullish(),
  output_config: z
    .object({
      effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullish(),
      format: z.object({ type: z.literal('json_schema'), schema: JsonSchemaSchema }).nullish()
    })
    .nullish()
})

export const MessagesSchema = PromptSchema.extend({
  max_tokens: z.number().int().positive(),
  stream: z.boolean().default(false),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  top_k: z.number().nullish(),
  stop_sequences: listOf(TextSchema),
  metadata: z.object({ user_id: TextSchema.nullish() }).nullish(),
  service_tier: z.enum(['auto', 'standard_only']).nullish(),
  speed: z.enum(['fast', 'standard']).nullish(),
  context_management: JsonObjectSchema.nullish(),
  mcp_servers: listOf(JsonObjectSchema),
  ...cached
})
