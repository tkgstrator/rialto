/**
 * Every vendor behind one interface. Callers that know only a vendor's name ask
 * here; the two sub-registries serve those that already know the kind.
 */
import type { CanonicalImageResponse } from '@/core/ir'
import type { Vendor } from '@/generated/prisma/client'
import { API_KEY_PROVIDERS } from './api-key-registry'
import type { BaseProvider, ProviderChatArgs, ProviderChatResult, ProviderImageArgs } from './base'
import { CLI_PROVIDERS } from './cli-registry'

export { AgyCliProvider } from './agy-cli'
export { AnthropicProvider } from './anthropic'
export { ApiKeyProvider } from './api-key-base'
export { getApiKeyProvider } from './api-key-registry'
export {
  type AccountProbe,
  type AuthCheck,
  BaseProvider,
  type ProviderAccount,
  type ProviderChatArgs,
  type ProviderChatResult,
  type ProviderImageArgs,
  type ProviderKind
} from './base'
export { ClaudeCliProvider } from './claude-cli'
export { CliProvider } from './cli-base'
export { getCliProvider } from './cli-registry'
export { CodexCliProvider } from './codex-cli'
export { GeminiProvider } from './gemini'
export { OpenAIProvider } from './openai'
export { OpenAICompatProvider } from './openai-compat'

export const PROVIDERS: Record<Vendor, BaseProvider> = { ...API_KEY_PROVIDERS, ...CLI_PROVIDERS }

export const getProvider = (vendor: Vendor): BaseProvider => PROVIDERS[vendor]

export const executeProviderChat = (args: ProviderChatArgs): Promise<ProviderChatResult> =>
  getProvider(args.account.vendor).executeChat(args)

export const executeProviderImage = (args: ProviderImageArgs): Promise<CanonicalImageResponse> =>
  getProvider(args.account.vendor).executeImage(args)
