/**
 * Gemini: `POST /v1beta/models/<model>:generateContent` and
 * `:streamGenerateContent`, request side.
 *
 * Google's servers accept both `systemInstruction` and `system_instruction`,
 * and its own examples use either, so keys are read in both spellings.
 */
import type { JSONObject, SharedV4ProviderOptions } from '@ai-sdk/provider'
import { z } from 'zod'
import {
  type CanonicalChatRequest,
  type CanonicalMessage,
  type CanonicalTool,
  type CanonicalToolChoice,
  GatewayError
} from '@/core/ir'
import { geminiSchema } from './gemini-schema'
import { optionsFromSignature } from './reasoning'
import {
  camelKeys,
  camelKeysShallow,
  FlagSchema,
  isRecord,
  JsonObjectSchema,
  JsonSchemaSchema,
  listOf,
  mergeTurns,
  NameSchema,
  normalizeToolCallId,
  optional,
  optionsFor,
  parseBody,
  TextSchema
} from './shared'

export { geminiEncoder } from './gemini-encode'

const either = <T extends z.ZodType>(schema: T) => z.preprocess(camelKeysShallow, schema)

const PartSchema = either(
  z.object({
    text: TextSchema.optional(),
    thought: z.boolean().default(false),
    thoughtSignature: TextSchema.optional(),
    inlineData: either(z.object({ mimeType: NameSchema, data: NameSchema })).optional(),
    fileData: either(z.object({ mimeType: NameSchema.optional(), fileUri: z.url() })).optional(),
    functionCall: z.object({ id: NameSchema.nullish(), name: NameSchema, args: JsonObjectSchema.nullish() }).optional(),
    functionResponse: z
      .object({ id: NameSchema.nullish(), name: NameSchema, response: JsonObjectSchema.nullish() })
      .optional()
  })
)
type Part = z.infer<typeof PartSchema>

const ContentSchema = z.object({ role: z.enum(['user', 'model', 'function']).nullish(), parts: listOf(PartSchema) })

const FunctionSchema = either(
  z.object({
    name: NameSchema,
    description: TextSchema.nullish(),
    parameters: JsonObjectSchema.nullish(),
    parametersJsonSchema: JsonSchemaSchema.nullish()
  })
)
const ToolSchema = either(
  z.strictObject(
    { functionDeclarations: listOf(FunctionSchema), googleSearch: JsonObjectSchema.optional() },
    'only functionDeclarations and googleSearch are supported'
  )
)

const ToolConfigSchema = either(
  z.object({
    functionCallingConfig: either(
      z.object({
        mode: z.enum(['MODE_UNSPECIFIED', 'AUTO', 'ANY', 'NONE', 'VALIDATED']).nullish(),
        allowedFunctionNames: listOf(NameSchema)
      })
    ).optional()
  })
)

const ThinkingConfigSchema = either(
  z.object({
    thinkingBudget: z.number().int().nullish(),
    includeThoughts: FlagSchema.nullish(),
    thinkingLevel: NameSchema.nullish()
  })
)

const GenerationConfigSchema = either(
  z.object({
    temperature: z.number().nullish(),
    topP: z.number().nullish(),
    topK: z.number().nullish(),
    maxOutputTokens: z.number().int().positive().nullish(),
    stopSequences: listOf(NameSchema),
    presencePenalty: z.number().nullish(),
    frequencyPenalty: z.number().nullish(),
    seed: z.number().int().nullish(),
    candidateCount: z.number().int().nullish(),
    responseMimeType: NameSchema.nullish(),
    responseSchema: JsonObjectSchema.nullish(),
    responseJsonSchema: JsonSchemaSchema.nullish(),
    responseModalities: listOf(NameSchema),
    thinkingConfig: ThinkingConfigSchema.nullish(),
    imageConfig: JsonObjectSchema.nullish(),
    mediaResolution: NameSchema.nullish()
  })
)
type GenerationConfig = z.infer<typeof GenerationConfigSchema>

const PromptShape = {
  contents: z.array(ContentSchema).nonempty(),
  // A bare string is not in the API reference, but the SDKs document it.
  systemInstruction: z.union([TextSchema, ContentSchema]).nullish(),
  tools: listOf(ToolSchema),
  toolConfig: ToolConfigSchema.nullish(),
  generationConfig: GenerationConfigSchema.nullish(),
  safetySettings: listOf(JsonObjectSchema)
}
const GenerateSchema = either(z.object(PromptShape))

// ------------------------------------------------------------- messages

/**
 * Calls are matched to results by position and name when the client leaves
 * out the ids, as Gemini itself did for a long time.
 */
const createCallIds = () => {
  const state = { count: 0 }
  const waiting: { id: string; name: string }[] = []
  return {
    forCall: (id: string | null | undefined, name: string): string => {
      state.count += 1
      const toolCallId = typeof id === 'string' ? normalizeToolCallId(id) : `call_${state.count}`
      waiting.push({ id: toolCallId, name })
      return toolCallId
    },
    forResult: (id: string | null | undefined, name: string): string => {
      const wanted = typeof id === 'string' ? normalizeToolCallId(id) : undefined
      const index = waiting.findIndex((call) => (wanted === undefined ? call.name === name : call.id === wanted))
      if (index === -1) return wanted === undefined ? normalizeToolCallId(`orphan_${name}`) : wanted
      const [call] = waiting.splice(index, 1)
      return call.id
    }
  }
}

/** The signature under Google's own name, on whichever part carried it. */
const signed = (part: Part): SharedV4ProviderOptions | undefined =>
  optionsFromSignature(part.thoughtSignature, 'google')

const mediaPart = (part: Part) => {
  const { inlineData, fileData, text } = part
  const providerOptions = signed(part)
  if (inlineData !== undefined) {
    const { mimeType: mediaType, data } = inlineData
    return [{ type: 'file' as const, mediaType, data: { type: 'data' as const, data }, providerOptions }]
  }
  if (fileData !== undefined) {
    const mediaType = fileData.mimeType === undefined ? 'application/octet-stream' : fileData.mimeType
    return [
      {
        type: 'file' as const,
        mediaType,
        data: { type: 'url' as const, url: new URL(fileData.fileUri) },
        providerOptions
      }
    ]
  }
  return text === undefined ? [] : [{ type: 'text' as const, text, providerOptions }]
}

type CallIds = ReturnType<typeof createCallIds>
type AssistantPart = Extract<CanonicalMessage, { role: 'assistant' }>['content'][number]

const modelPart = (part: Part, ids: CallIds): AssistantPart[] => {
  const { functionCall: call, text } = part
  const providerOptions = signed(part)
  if (call !== undefined) {
    const input = call.args === undefined || call.args === null ? {} : call.args
    const toolCallId = ids.forCall(call.id, call.name)
    return [{ type: 'tool-call', toolCallId, toolName: call.name, input, providerOptions }]
  }
  if (part.thought) return [{ type: 'reasoning', text: text === undefined ? '' : text, providerOptions }]
  return mediaPart(part)
}

const userPart = (part: Part, ids: CallIds): CanonicalMessage[] => {
  const { functionResponse: result } = part
  if (result === undefined) {
    const content = mediaPart(part)
    return content.length === 0 ? [] : [{ role: 'user', content }]
  }
  const value = result.response === undefined || result.response === null ? {} : result.response
  const toolCallId = ids.forResult(result.id, result.name)
  return [
    {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId, toolName: result.name, output: { type: 'json', value } }]
    }
  ]
}

const toMessages = ({ contents, systemInstruction }: z.infer<typeof GenerateSchema>): CanonicalMessage[] => {
  const ids = createCallIds()
  const parts =
    systemInstruction === undefined || systemInstruction === null || typeof systemInstruction === 'string'
      ? [{ text: optional(systemInstruction) }]
      : systemInstruction.parts
  const system = parts.flatMap(({ text }) => (text === undefined || text.length === 0 ? [] : [text])).join('\n\n')
  const turns = contents.flatMap(({ role, parts: turn }): CanonicalMessage[] =>
    role === 'model'
      ? [{ role: 'assistant', content: turn.flatMap((part) => modelPart(part, ids)) }]
      : turn.flatMap((part) => userPart(part, ids))
  )
  return [...(system.length === 0 ? [] : [{ role: 'system' as const, content: system }]), ...mergeTurns(turns)]
}

// ---------------------------------------------------------------- tools

const functionTool = (declared: z.infer<typeof FunctionSchema>): CanonicalTool => {
  const { name, description, parameters, parametersJsonSchema } = declared
  const inputSchema =
    parametersJsonSchema === undefined || parametersJsonSchema === null
      ? geminiSchema(optional(parameters))
      : parametersJsonSchema
  return { type: 'function', name, description: optional(description), inputSchema }
}

// Google's clients may write either case; the SDK sends the settings as they are.
const searchTool = (settings: JSONObject): CanonicalTool => {
  const args = camelKeys(settings)
  return { type: 'provider', id: 'google.google_search', name: 'google_search', args: isRecord(args) ? args : {} }
}

const toTools = (tools: z.infer<typeof ToolSchema>[], allowed: string[]): CanonicalTool[] =>
  tools.flatMap(({ functionDeclarations, googleSearch }) => [
    ...functionDeclarations.filter(({ name }) => allowed.length === 0 || allowed.includes(name)).map(functionTool),
    ...(googleSearch === undefined ? [] : [searchTool(googleSearch)])
  ])

const toToolChoice = (mode: string | null | undefined, allowed: string[]): CanonicalToolChoice | undefined => {
  if (mode === 'NONE') return { type: 'none' }
  if (mode === 'ANY') return allowed.length === 1 ? { type: 'tool', toolName: allowed[0] } : { type: 'required' }
  return mode === 'AUTO' || mode === 'VALIDATED' ? { type: 'auto' } : undefined
}

// ------------------------------------------------------------- settings

const LevelSchema = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh'])

const toReasoning = (config: z.infer<typeof ThinkingConfigSchema>): CanonicalChatRequest['reasoning'] => {
  const level = LevelSchema.safeParse(config.thinkingLevel?.toLowerCase())
  if (level.success) return level.data
  const budget = optional(config.thinkingBudget)
  // -1 lets the model decide.
  if (budget === undefined || budget < 0) return undefined
  if (budget === 0) return 'none'
  if (budget <= 4_096) return 'low'
  return budget <= 12_288 ? 'medium' : 'high'
}

const thinkingOption = (config: z.infer<typeof ThinkingConfigSchema>): JSONObject => {
  const level = LevelSchema.safeParse(config.thinkingLevel?.toLowerCase())
  return {
    thinkingBudget: optional(config.thinkingBudget),
    includeThoughts: optional(config.includeThoughts),
    thinkingLevel: level.success ? level.data : undefined
  }
}

const toResponseFormat = (config: GenerationConfig): CanonicalChatRequest['responseFormat'] => {
  if (config.responseMimeType !== 'application/json') return undefined
  const { responseSchema: schema, responseJsonSchema: jsonSchema } = config
  if (jsonSchema !== undefined && jsonSchema !== null) return { type: 'json', schema: jsonSchema }
  return schema === undefined || schema === null ? { type: 'json' } : { type: 'json', schema: geminiSchema(schema) }
}

const googleOptions = (config: GenerationConfig, safetySettings: JSONObject[]): JSONObject => {
  const imageConfig = JsonObjectSchema.safeParse(camelKeys(config.imageConfig))
  const { responseModalities: modalities, thinkingConfig: thinking } = config
  return {
    responseModalities: modalities.length === 0 ? undefined : modalities.map((modality) => modality.toUpperCase()),
    thinkingConfig: thinking === undefined || thinking === null ? undefined : thinkingOption(thinking),
    imageConfig: imageConfig.success ? imageConfig.data : undefined,
    mediaResolution: optional(config.mediaResolution),
    safetySettings: safetySettings.length === 0 ? undefined : safetySettings
  }
}

const samplingOf = (config: GenerationConfig) => ({
  maxOutputTokens: optional(config.maxOutputTokens),
  temperature: optional(config.temperature),
  topP: optional(config.topP),
  topK: optional(config.topK),
  presencePenalty: optional(config.presencePenalty),
  frequencyPenalty: optional(config.frequencyPenalty),
  seed: optional(config.seed),
  stopSequences: config.stopSequences.length === 0 ? undefined : config.stopSequences
})

const NO_CONFIG: GenerationConfig = { stopSequences: [], responseModalities: [] }

/** The model and whether to stream come from the URL, not the body. */
export const decodeGeminiRequest = (
  body: unknown,
  { model, stream }: { model: string; stream: boolean }
): CanonicalChatRequest => {
  const parsed = parseBody(GenerateSchema, body)
  const { generationConfig, toolConfig, tools: declared } = parsed
  const config = generationConfig === undefined || generationConfig === null ? NO_CONFIG : generationConfig
  if (typeof config.candidateCount === 'number' && config.candidateCount !== 1) {
    throw new GatewayError('invalid_request', 'candidateCount: only one candidate per request is supported.')
  }
  const calling = toolConfig?.functionCallingConfig
  const allowed = calling?.mode === 'ANY' ? calling.allowedFunctionNames : []
  const tools = toTools(declared, allowed)
  return {
    surface: 'gemini-generate',
    model,
    stream,
    messages: toMessages(parsed),
    tools: tools.length === 0 ? undefined : tools,
    toolChoice: toToolChoice(calling?.mode, allowed),
    ...samplingOf(config),
    reasoning:
      config.thinkingConfig === undefined || config.thinkingConfig === null
        ? undefined
        : toReasoning(config.thinkingConfig),
    responseFormat: toResponseFormat(config),
    providerOptions: optionsFor('google', googleOptions(config, parsed.safetySettings))
  }
}
