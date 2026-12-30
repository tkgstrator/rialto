/**
 * What the inbound surfaces have in common: the encoder contract, the zod
 * pieces every wire schema needs, and conversions that are not particular
 * to one format.
 */
import { createHash } from 'node:crypto'
import type { JSONObject, SharedV4ProviderOptions } from '@ai-sdk/provider'
import { z } from 'zod'
import {
  type CanonicalChatRequest,
  type CanonicalChatResponse,
  type CanonicalFinishReason,
  type CanonicalMessage,
  type CanonicalStreamEvent,
  type CanonicalTool,
  GatewayError
} from '@/core/ir'

export interface EncodeContext {
  request: CanonicalChatRequest
  /** The request as sent, for settings that only shape the answer. */
  body: unknown
  /** The request path, which decides the envelope of a streamed error. */
  path: string
  /** Unique per answer; each surface puts its own prefix in front. */
  id: string
  /** The model name reported to the client: the one that answered. */
  model: string
  createdAtMs: number
}

export interface SseFrame {
  event?: string
  data: Record<string, unknown> | '[DONE]'
}

export interface ChatEncoder {
  encodeResponse: (response: CanonicalChatResponse, context: EncodeContext) => Record<string, unknown>
  encodeStream: (events: AsyncIterable<CanonicalStreamEvent>, context: EncodeContext) => AsyncGenerator<SseFrame>
}

// ------------------------------------------------------------------ zod

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export type JsonSchema = Extract<CanonicalTool, { type: 'function' }>['inputSchema']

/** Text that may legitimately be empty. */
export const TextSchema = z.string().min(0)
export const NameSchema = z.string().nonempty()
/** For settings where "not sent" and "false" mean different things. */
export const FlagSchema = z.literal([true, false])
export const EffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
// Everything here came out of JSON.parse, so an object is a JSON object.
export const JsonObjectSchema = z.custom<JSONObject>(isRecord, 'must be an object')
export const JsonSchemaSchema = z.custom<JsonSchema>(isRecord, 'must be a JSON schema object')

/** A list that clients leave out, or send as null, when it is empty. */
export const listOf = <T extends z.ZodType>(item: T) =>
  z
    .array(item)
    .nullish()
    .transform((value) => (value === undefined || value === null ? [] : value))

/** null and "not sent" are the same thing to every caller in here. */
export const optional = <T>(value: T | null | undefined): T | undefined => (value === null ? undefined : value)

export const parseBody = <T>(schema: z.ZodType<T>, body: unknown): T => {
  const parsed = schema.safeParse(body)
  if (parsed.success) return parsed.data
  const [issue] = parsed.error.issues
  const where = issue.path.length === 0 ? 'body' : issue.path.join('.')
  throw new GatewayError('invalid_request', `${where}: ${issue.message}`)
}

/** Provider options without the unset ones; undefined when none is set. */
export const optionsFor = (provider: string, options: JSONObject): SharedV4ProviderOptions | undefined => {
  const set = Object.entries(options).filter(([, value]) => value !== undefined)
  return set.length === 0 ? undefined : { [provider]: Object.fromEntries(set) }
}

const camelKey = (key: string): string => key.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase())

/** `max_uses` to `maxUses`, at every depth. Not for user data or schemas. */
export const camelKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(camelKeys)
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [camelKey(key), camelKeys(inner)]))
}

/** The same for one level, for objects that carry user data further down. */
export const camelKeysShallow = (value: unknown): unknown =>
  isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [camelKey(key), inner])) : value

// ---------------------------------------------------------------- tools

const TOOL_CALL_ID = /^[a-zA-Z0-9_-]{1,64}$/

/**
 * Anthropic refuses ids outside this alphabet, and the others cap the
 * length. Deterministic, so that a call and its result, which may arrive in
 * different requests, still carry the same id.
 */
export const normalizeToolCallId = (id: string): string => {
  if (TOOL_CALL_ID.test(id)) return id
  const readable = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 47)
  return `${readable}_${createHash('sha256').update(id).digest('hex').slice(0, 16)}`
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * A tool call's arguments as an object, which every vendor requires. Models
 * do write malformed arguments and clients replay them; the text is kept so
 * that the conversation can go on.
 */
export const parseToolInput = (text: string): JSONObject => {
  if (text.trim().length === 0) return {}
  const parsed = JsonObjectSchema.safeParse(parseJson(text))
  return parsed.success ? parsed.data : { input: text }
}

/** Tool results name only the call; vendors also want the tool's name. */
export const createToolNames = () => {
  const names = new Map<string, string>()
  return {
    remember: (id: string, name: string): string => {
      const toolCallId = normalizeToolCallId(id)
      names.set(toolCallId, name)
      return toolCallId
    },
    nameOf: (id: string): string => {
      const name = names.get(normalizeToolCallId(id))
      return name === undefined ? 'unknown' : name
    }
  }
}

// ------------------------------------------------------------- messages

/**
 * Join neighbours with the same role. Some formats spread one turn over
 * several entries, and a vendor that checks turns wants the reasoning, the
 * text and the calls in one. Extends the messages it is given, which a
 * decoder has only just built.
 */
export const mergeTurns = (messages: CanonicalMessage[]): CanonicalMessage[] => {
  const merged: CanonicalMessage[] = []
  for (const message of messages) {
    const last = merged.at(-1)
    if (last?.role === 'assistant' && message.role === 'assistant') last.content.push(...message.content)
    else if (last?.role === 'tool' && message.role === 'tool') last.content.push(...message.content)
    else if (last?.role === 'user' && message.role === 'user') last.content.push(...message.content)
    else merged.push(message)
  }
  return merged
}

type FilePart = Extract<Extract<CanonicalMessage, { role: 'user' }>['content'][number], { type: 'file' }>

/** A `data:` URL is taken apart; any other is left for the vendor to fetch. */
export const filePartFromUrl = (url: string, mediaType: string): FilePart => {
  const inline = /^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/s.exec(url)
  if (inline !== null) {
    const [, declared, data] = inline
    return { type: 'file', mediaType: declared.length === 0 ? mediaType : declared, data: { type: 'data', data } }
  }
  if (!/^https?:/i.test(url) || !URL.canParse(url)) {
    throw new GatewayError('invalid_request', 'File URLs must be http(s) or base64 data: URLs.')
  }
  return { type: 'file', mediaType, data: { type: 'url', url: new URL(url) } }
}

const toBase64 = (data: string | Uint8Array): string =>
  typeof data === 'string' ? data : Buffer.from(data).toString('base64')

type ResponseFile = Extract<CanonicalStreamEvent, { type: 'file' }>

export const fileAsBase64 = (file: ResponseFile): string | undefined =>
  file.data.type === 'data' ? toBase64(file.data.data) : undefined

/** For formats whose answers are text only. */
export const fileAsMarkdown = (file: ResponseFile): string => {
  const url =
    file.data.type === 'url' ? file.data.url.href : `data:${file.mediaType};base64,${toBase64(file.data.data)}`
  return file.mediaType.startsWith('image/') ? `![image](${url})` : `[file](${url})`
}

// --------------------------------------------------------------- finish

/**
 * Some vendors report a plain stop although they called a tool. Clients
 * decide by the finish reason whether to run tools, so it has to agree.
 */
export const finishOf = (reason: CanonicalFinishReason, hasToolCalls: boolean): CanonicalFinishReason['unified'] =>
  hasToolCalls && (reason.unified === 'stop' || reason.unified === 'other') ? 'tool-calls' : reason.unified

/** A call the client must run, as opposed to one the vendor already ran. */
export const isClientToolCall = (
  part: CanonicalChatResponse['content'][number]
): part is Extract<CanonicalChatResponse['content'][number], { type: 'tool-call' }> =>
  part.type === 'tool-call' && part.providerExecuted !== true

export const toSeconds = (ms: number): number => Math.floor(ms / 1000)
