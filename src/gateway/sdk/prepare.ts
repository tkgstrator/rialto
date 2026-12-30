/** Adjusting a canonical request to the vendor about to receive it. */
import type { JSONObject, SharedV4ProviderOptions } from '@ai-sdk/provider'
import { type CanonicalChatRequest, type CanonicalMessage, type CanonicalTool, GatewayError } from '@/core/ir'
import type { Vendor } from '@/generated/prisma/client'
import { isWebSearch, maxSearchesOf, searchRefusal, searchToolFor, withMaxSearches } from './web-search'

const withOptions = (
  options: SharedV4ProviderOptions | undefined,
  provider: string,
  defaults: JSONObject
): SharedV4ProviderOptions => ({ ...options, [provider]: { ...defaults, ...options?.[provider] } })

const PROVIDER_PREFIX: Partial<Record<Vendor, string>> = {
  anthropic: 'anthropic.',
  openai: 'openai.',
  gemini: 'google.'
}

const isNative = (tool: CanonicalTool, vendor: Vendor): boolean => {
  if (tool.type === 'function') return true
  const prefix = PROVIDER_PREFIX[vendor]
  return prefix !== undefined && tool.id.startsWith(prefix)
}

const refusalOf = (tool: CanonicalTool, vendor: Vendor): string | null => {
  if (tool.type === 'function' || isNative(tool, vendor)) return null
  if (isWebSearch(tool)) return searchRefusal(tool, vendor)
  return `Tool "${tool.name}" (${tool.id}) is specific to its native provider and is not supported by ${vendor}.`
}

export const hasStopSequences = ({ stopSequences }: CanonicalChatRequest): boolean =>
  stopSequences !== undefined && stopSequences.length > 0

/**
 * Terms that only matter with tools the vendor runs. A function is run by the
 * client, so max_tool_calls does not count it and has nothing to limit there.
 */
const builtInRefusal = (request: CanonicalChatRequest, builtIn: CanonicalTool[], vendor: Vendor): string | null => {
  if (builtIn.length === 0) return null
  if (vendor === 'openai') {
    return hasStopSequences(request)
      ? 'Stop sequences cannot be combined with built-in tools on openai: Chat Completions has only the one, the Responses API only the other.'
      : null
  }
  if (request.maxToolCalls === undefined) return null
  // Anthropic's max_uses is per tool: with one tool it says the same thing.
  if (vendor === 'anthropic' && builtIn.length === 1 && builtIn.every(isWebSearch)) return null
  return `max_tool_calls is not supported by ${vendor} with these tools. Remove it, or use a model served by OpenAI.`
}

/**
 * Why `vendor` cannot answer on the terms the client asked for; null when it
 * can. The router asks first, to leave out targets that cannot.
 */
export const requestRefusal = (request: CanonicalChatRequest, vendor: Vendor): string | null => {
  const { tools } = request
  if (tools === undefined) return null
  const refusal = tools.map((tool) => refusalOf(tool, vendor)).find((reason) => reason !== null)
  if (refusal !== undefined) return refusal
  return builtInRefusal(
    request,
    tools.filter(({ type }) => type === 'provider'),
    vendor
  )
}

const adaptTool = (tool: CanonicalTool, request: CanonicalChatRequest, vendor: Vendor): CanonicalTool => {
  const { surface, maxToolCalls } = request
  if (tool.type === 'function') {
    // OpenAI enforces schemas strictly unless told otherwise, which makes
    // every optional argument required. Its own clients know that.
    const isUnaware = vendor === 'openai' && surface !== 'openai-responses' && tool.strict === undefined
    return isUnaware ? { ...tool, strict: false } : tool
  }
  if (isNative(tool, vendor) || !isWebSearch(tool)) return tool
  const search = searchToolFor(withMaxSearches(tool, maxToolCalls), vendor)
  return search === null ? tool : search
}

/** Non-Anthropic vendors cannot read Anthropic's custom tool_reference blocks. */
const adaptToolReferences = (messages: CanonicalMessage[]): CanonicalMessage[] =>
  messages.map((message) => {
    if (message.role !== 'tool') return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'tool-result' || part.output.type !== 'content') return part
        return {
          ...part,
          output: {
            type: 'content',
            value: part.output.value.map((item) => {
              const anthropic = item.type === 'custom' ? item.providerOptions?.anthropic : undefined
              if (anthropic?.type === 'tool-reference' && typeof anthropic.toolName === 'string') {
                return { type: 'text' as const, text: `[tool_reference: ${anthropic.toolName}]` }
              }
              return item
            })
          }
        }
      })
    }
  })

export const prepareRequest = (request: CanonicalChatRequest, vendor: Vendor): CanonicalChatRequest => {
  const refusal = requestRefusal(request, vendor)
  if (refusal !== null) throw new GatewayError('invalid_request', refusal)
  const messages = vendor === 'anthropic' ? request.messages : adaptToolReferences(request.messages)
  const adapted = { ...request, messages, tools: request.tools?.map((tool) => adaptTool(tool, request, vendor)) }
  // Nothing is stored: the next turn may go to another account, which could
  // not look it up. The reasoning then comes back encrypted instead.
  if (vendor === 'openai') {
    const maxToolCalls = maxSearchesOf(request.tools, request.maxToolCalls)
    const defaults = { store: false, ...(maxToolCalls === undefined ? {} : { maxToolCalls }) }
    return { ...adapted, providerOptions: withOptions(request.providerOptions, 'openai', defaults) }
  }
  // The client's own thinking and effort settings are in the provider
  // options; the canonical effort is a translation for the other vendors.
  if (vendor === 'anthropic' && request.surface === 'anthropic-messages') return { ...adapted, reasoning: undefined }
  // Gemini leaves its thoughts out unless asked, which reads as a stall.
  const wantsThoughts = request.reasoning !== undefined && request.reasoning !== 'none'
  if (vendor === 'gemini' && request.surface !== 'gemini-generate' && wantsThoughts) {
    const thinkingConfig = { includeThoughts: true }
    return { ...adapted, providerOptions: withOptions(request.providerOptions, 'google', { thinkingConfig }) }
  }
  return adapted
}

export const withoutEncryptedReasoning = (request: CanonicalChatRequest): CanonicalChatRequest => ({
  ...request,
  messages: request.messages.map((message) =>
    message.role === 'assistant'
      ? { ...message, content: message.content.filter((part) => part.type !== 'reasoning') }
      : message
  )
})
