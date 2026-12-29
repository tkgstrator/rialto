/** Adjusting a canonical request to the vendor about to receive it. */
import type { JSONObject, SharedV4ProviderOptions } from '@ai-sdk/provider'
import { type CanonicalChatRequest, type CanonicalMessage, type CanonicalTool, GatewayError } from '@/core/ir'
import type { Vendor } from '@/generated/prisma/client'

const withOptions = (
  options: SharedV4ProviderOptions | undefined,
  provider: string,
  defaults: JSONObject
): SharedV4ProviderOptions => ({ ...options, [provider]: { ...defaults, ...options?.[provider] } })

const isWebSearch = (tool: CanonicalTool): boolean =>
  tool.type === 'provider' && /^(anthropic\.web_search_\d+|openai\.web_search|google\.google_search)/.test(tool.id)

// Every vendor has a web search of its own. The settings differ too much to
// carry over, so another vendor's search runs with its defaults.
const WEB_SEARCH: Partial<Record<Vendor, CanonicalTool>> = {
  anthropic: { type: 'provider', id: 'anthropic.web_search_20250305', name: 'web_search', args: {} },
  openai: { type: 'provider', id: 'openai.web_search', name: 'web_search', args: {} },
  gemini: { type: 'provider', id: 'google.google_search', name: 'google_search', args: {} }
}

const PROVIDER_PREFIX: Partial<Record<Vendor, string>> = {
  anthropic: 'anthropic.',
  openai: 'openai.',
  gemini: 'google.'
}

const adaptTool = (tool: CanonicalTool, { surface }: CanonicalChatRequest, vendor: Vendor): CanonicalTool => {
  if (tool.type === 'function') {
    // OpenAI enforces schemas strictly unless told otherwise, which makes
    // every optional argument required. Its own clients know that.
    const isUnaware = vendor === 'openai' && surface !== 'openai-responses' && tool.strict === undefined
    return isUnaware ? { ...tool, strict: false } : tool
  }
  const prefix = PROVIDER_PREFIX[vendor]
  if (prefix !== undefined && tool.id.startsWith(prefix)) return tool
  const search = WEB_SEARCH[vendor]
  if (isWebSearch(tool) && search !== undefined) return search
  throw new GatewayError(
    'invalid_request',
    `Tool "${tool.name}" (${tool.id}) is specific to its native provider and is not supported by ${vendor}.`
  )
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
  const messages = vendor === 'anthropic' ? request.messages : adaptToolReferences(request.messages)
  const adapted = { ...request, messages, tools: request.tools?.map((tool) => adaptTool(tool, request, vendor)) }
  // Nothing is stored: the next turn may go to another account, which could
  // not look it up. The reasoning then comes back encrypted instead.
  if (vendor === 'openai') {
    return { ...adapted, providerOptions: withOptions(request.providerOptions, 'openai', { store: false }) }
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
