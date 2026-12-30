/** Chat with an API key account, as the router calls it. See `providers/`. */
import type { LanguageModelV4 } from '@ai-sdk/provider'
import type { CanonicalChatRequest, CanonicalChatResponse, CanonicalStreamEvent } from '@/core/ir'
import type { Account } from '@/generated/prisma/client'
import { getApiKeyProvider } from '../providers/api-key-registry'

export interface ChatExecutorArgs {
  account: Account
  upstreamModel: string
  request: CanonicalChatRequest
  /** Aborted when the client goes away. */
  signal: AbortSignal
}

/**
 * Sends one request with one account. A failure before the first output
 * rejects; a later one is the stream's last event.
 */
export type ChatExecutor = (
  args: ChatExecutorArgs
) => Promise<CanonicalChatResponse | AsyncIterable<CanonicalStreamEvent>>

export type LanguageModelFactory = (
  args: Pick<ChatExecutorArgs, 'account' | 'upstreamModel' | 'request'>
) => LanguageModelV4

export const createLanguageModel: LanguageModelFactory = (args) =>
  getApiKeyProvider(args.account.vendor).createLanguageModel(args)

export const createSdkChatExecutor =
  (createModel: LanguageModelFactory = createLanguageModel): ChatExecutor =>
  async (args) =>
    // Only the request differs from `args` by then: it has been prepared.
    getApiKeyProvider(args.account.vendor).runChat(args, ({ request }) => createModel({ ...args, request }))

export const executeSdkChat: ChatExecutor = createSdkChatExecutor()
