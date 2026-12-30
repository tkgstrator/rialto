import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import type { CanonicalImageResponse } from '@/core/ir'
import { apiKeyOf, baseUrlOf } from '../sdk/account'
import { asFetch, fetchFor } from '../sdk/upstream-fetch'
import { ApiKeyProvider, type ProviderModelArgs } from './api-key-base'
import type { ProviderImageArgs } from './base'
import { executeOpenAIImages } from './openai-images'

export class OpenAICompatProvider extends ApiKeyProvider {
  readonly vendor = 'openai_compat' as const
  readonly defaultBaseUrl = undefined
  readonly allowsAnonymous = true
  readonly supportsImages = true
  readonly probePath = '/models'

  probeHeaders(apiKey: string): Record<string, string> {
    return { authorization: `Bearer ${apiKey}` }
  }

  createLanguageModel({ account, upstreamModel }: ProviderModelArgs): LanguageModelV4 {
    return createOpenAICompatible({
      name: 'openaiCompatible',
      // Local servers often want none.
      apiKey: account.secretEnc === null ? undefined : apiKeyOf(account),
      baseURL: baseUrlOf(account),
      includeUsage: true,
      supportsStructuredOutputs: true,
      fetch: asFetch(fetchFor(account))
    })(upstreamModel)
  }

  protected generateImages(args: ProviderImageArgs): Promise<CanonicalImageResponse> {
    return executeOpenAIImages(args, this.defaultBaseUrl)
  }
}

export const openaiCompatProvider = new OpenAICompatProvider()
