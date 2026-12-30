import { createAnthropic } from '@ai-sdk/anthropic'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import type { CanonicalChatRequest, CanonicalTool } from '@/core/ir'
import { apiKeyOf, baseUrlOf } from '../sdk/account'
import { asFetch, type Fetch, fetchFor } from '../sdk/upstream-fetch'
import { isWebSearch, type WebSearchSpec, withoutNulls } from '../sdk/web-search'
import { ApiKeyProvider, type ProviderModelArgs } from './api-key-base'

/**
 * The SDK takes max_tokens to exclude the thinking budget and adds it on
 * top. A client that speaks Anthropic's format has already included it.
 */
const keepMaxTokens =
  (send: Fetch, maxTokens: number | undefined): Fetch =>
  (input, init) => {
    if (maxTokens === undefined || typeof init?.body !== 'string') return send(input, init)
    const body: unknown = JSON.parse(init.body)
    if (typeof body !== 'object' || body === null || !('max_tokens' in body) || typeof body.max_tokens !== 'number') {
      return send(input, init)
    }
    const max_tokens = Math.min(body.max_tokens, maxTokens)
    return send(input, { ...init, body: JSON.stringify({ ...body, max_tokens }) })
  }

export class AnthropicProvider extends ApiKeyProvider {
  readonly vendor = 'anthropic' as const
  readonly defaultBaseUrl = 'https://api.anthropic.com/v1'
  readonly nativeToolPrefix = 'anthropic.'
  readonly needsToolReferenceAdaptation = false
  readonly probePath = '/models?limit=1'
  readonly webSearchSpec: WebSearchSpec = {
    canHonor: (name, settings) => {
      if (name === 'userLocation' || name === 'maxUses' || name === 'allowedDomains') return true
      // Anthropic takes one of the two lists, not both.
      return name === 'blockedDomains' && settings.allowedDomains === undefined
    },
    toTool: ({ userLocation, ...settings }) => ({
      type: 'provider',
      id: 'anthropic.web_search_20250305',
      name: 'web_search',
      args: { ...settings, ...(userLocation === undefined ? {} : { userLocation: withoutNulls(userLocation) }) }
    })
  }

  probeHeaders(apiKey: string): Record<string, string> {
    return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
  }

  createLanguageModel({ account, upstreamModel, request }: ProviderModelArgs): LanguageModelV4 {
    const maxTokens = request.surface === 'anthropic-messages' ? request.maxOutputTokens : undefined
    return createAnthropic({
      apiKey: apiKeyOf(account),
      baseURL: baseUrlOf(account, this.defaultBaseUrl),
      fetch: asFetch(keepMaxTokens(fetchFor(account), maxTokens))
    })(upstreamModel)
  }

  protected refuseBuiltInTools(request: CanonicalChatRequest, builtIn: CanonicalTool[]): string | null {
    // Anthropic's max_uses is per tool: with one tool it says the same thing.
    if (builtIn.length === 1 && builtIn.every(isWebSearch)) return null
    return super.refuseBuiltInTools(request, builtIn)
  }

  protected prepareProviderRequest(
    adapted: CanonicalChatRequest,
    original: CanonicalChatRequest
  ): CanonicalChatRequest {
    // The client's own thinking and effort settings are in the provider
    // options; the canonical effort is a translation for the other vendors.
    return original.surface === 'anthropic-messages' ? { ...adapted, reasoning: undefined } : adapted
  }
}

export const anthropicProvider = new AnthropicProvider()
