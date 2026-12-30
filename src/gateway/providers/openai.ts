import { createOpenAI } from '@ai-sdk/openai'
import { APICallError, type LanguageModelV4 } from '@ai-sdk/provider'
import type { CanonicalChatRequest, CanonicalImageResponse, CanonicalResponsePart, CanonicalTool } from '@/core/ir'
import { apiKeyOf, baseUrlOf } from '../sdk/account'
import { asFetch, fetchFor } from '../sdk/upstream-fetch'
import { areBareDomains, maxSearchesOf, type WebSearchSpec, withoutNulls } from '../sdk/web-search'
import {
  ApiKeyProvider,
  hasStopSequences,
  type ProviderModelArgs,
  withoutEncryptedReasoning,
  withProviderOptions
} from './api-key-base'
import type { ProviderImageArgs } from './base'
import { executeOpenAIImages } from './openai-images'

/**
 * OpenAI returns one reasoning item as a part per summary paragraph, each
 * with a copy of the encrypted whole. Sent back like that it would count as
 * several items, so the paragraphs are joined again.
 */
const joinReasoning = (parts: CanonicalResponsePart[]): CanonicalResponsePart[] => {
  const joined: CanonicalResponsePart[] = []
  for (const part of parts) {
    const last = joined.at(-1)
    const itemId = part.providerMetadata?.openai?.itemId
    const isSameItem = itemId !== undefined && itemId === last?.providerMetadata?.openai?.itemId
    if (isSameItem && part.type === 'reasoning' && last?.type === 'reasoning') last.text += `\n\n${part.text}`
    else joined.push({ ...part })
  }
  return joined
}

/**
 * Encrypted reasoning can only be read by the organization it was made for.
 * After a failover to another one, the conversation goes on without it.
 */
const isForeignReasoning = (error: unknown): boolean =>
  APICallError.isInstance(error) &&
  error.statusCode === 400 &&
  error.responseBody?.includes('invalid_encrypted_content') === true

export class OpenAIProvider extends ApiKeyProvider {
  readonly vendor = 'openai' as const
  readonly defaultBaseUrl = 'https://api.openai.com/v1'
  readonly nativeToolPrefix = 'openai.'
  readonly supportsImages = true
  readonly probePath = '/models'
  readonly webSearchSpec: WebSearchSpec = {
    canHonor: (name, settings) => {
      if (name === 'userLocation') return true
      if (name === 'maxUses') return typeof settings.maxUses === 'number'
      return (name === 'allowedDomains' || name === 'blockedDomains') && areBareDomains(settings[name])
    },
    // maxUses is a setting of the request there, see maxSearchesOf.
    toTool: ({ userLocation, maxUses: _maxUses, ...filters }) => ({
      type: 'provider',
      id: 'openai.web_search',
      name: 'web_search',
      args: {
        ...(Object.keys(filters).length === 0 ? {} : { filters }),
        ...(userLocation === undefined ? {} : { userLocation: withoutNulls(userLocation) })
      }
    })
  }

  probeHeaders(apiKey: string): Record<string, string> {
    return { authorization: `Bearer ${apiKey}` }
  }

  createLanguageModel({ account, upstreamModel, request }: ProviderModelArgs): LanguageModelV4 {
    const provider = createOpenAI({
      apiKey: apiKeyOf(account),
      baseURL: baseUrlOf(account, this.defaultBaseUrl),
      fetch: asFetch(fetchFor(account))
    })
    // The Responses API: with tools, newer models do not reason on Chat
    // Completions at all. But only the latter can stop at a sequence.
    return hasStopSequences(request) ? provider.chat(upstreamModel) : provider.responses(upstreamModel)
  }

  protected refuseBuiltInTools(request: CanonicalChatRequest): string | null {
    return hasStopSequences(request)
      ? 'Stop sequences cannot be combined with built-in tools on openai: Chat Completions has only the one, the Responses API only the other.'
      : null
  }

  protected adaptFunctionTool(
    tool: Extract<CanonicalTool, { type: 'function' }>,
    request: CanonicalChatRequest
  ): CanonicalTool {
    // OpenAI enforces schemas strictly unless told otherwise, which makes
    // every optional argument required. Its own clients know that.
    const isUnaware = request.surface !== 'openai-responses' && tool.strict === undefined
    return isUnaware ? { ...tool, strict: false } : tool
  }

  protected prepareProviderRequest(
    adapted: CanonicalChatRequest,
    original: CanonicalChatRequest
  ): CanonicalChatRequest {
    // Nothing is stored: the next turn may go to another account, which could
    // not look it up. The reasoning then comes back encrypted instead.
    const maxToolCalls = maxSearchesOf(original.tools, original.maxToolCalls)
    const defaults = { store: false, ...(maxToolCalls === undefined ? {} : { maxToolCalls }) }
    return { ...adapted, providerOptions: withProviderOptions(original.providerOptions, 'openai', defaults) }
  }

  protected postProcessParts(parts: CanonicalResponsePart[]): CanonicalResponsePart[] {
    return joinReasoning(parts)
  }

  protected retryRequestOnError(request: CanonicalChatRequest, error: unknown): CanonicalChatRequest | null {
    return isForeignReasoning(error) ? withoutEncryptedReasoning(request) : null
  }

  protected generateImages(args: ProviderImageArgs): Promise<CanonicalImageResponse> {
    return executeOpenAIImages(args, this.defaultBaseUrl)
  }
}

export const openaiProvider = new OpenAIProvider()
