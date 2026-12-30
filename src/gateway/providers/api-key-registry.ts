import { GatewayError } from '@/core/ir'
import { type ApiKeyVendor, isApiKeyVendor } from '@/core/vendors'
import type { Vendor } from '@/generated/prisma/client'
import { anthropicProvider } from './anthropic'
import type { ApiKeyProvider } from './api-key-base'
import { geminiProvider } from './gemini'
import { openaiProvider } from './openai'
import { openaiCompatProvider } from './openai-compat'

export const API_KEY_PROVIDERS: Record<ApiKeyVendor, ApiKeyProvider> = {
  anthropic: anthropicProvider,
  openai: openaiProvider,
  gemini: geminiProvider,
  openai_compat: openaiCompatProvider
}

export const getApiKeyProvider = (vendor: Vendor): ApiKeyProvider => {
  if (!isApiKeyVendor(vendor)) throw new GatewayError('internal_error', `${vendor} is not an API key vendor`)
  return API_KEY_PROVIDERS[vendor]
}
