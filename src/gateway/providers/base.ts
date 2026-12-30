import type { AccountQuota } from '@/core/account-pool'
import type {
  CanonicalChatRequest,
  CanonicalChatResponse,
  CanonicalImageRequest,
  CanonicalImageResponse,
  CanonicalStreamEvent
} from '@/core/ir'
import { GatewayError } from '@/core/ir'
import type { Account, Vendor } from '@/generated/prisma/client'

export type ProviderKind = 'api_key' | 'cli_harness'

/** Structural account shape satisfied by Account, AccountRecord, and HarnessAccount without casts. */
export type ProviderAccount = Pick<Account, 'id' | 'vendor' | 'secretEnc'> & {
  baseUrl?: string | null
}

export interface ProviderChatArgs {
  account: ProviderAccount
  upstreamModel: string
  request: CanonicalChatRequest
  /** Aborted when the client goes away. Optional for direct CLI calls. */
  signal?: AbortSignal
  /** CLI-only execution timeout override after acquiring a concurrency slot. */
  timeoutMs?: number
  /** CLI-only queue wait timeout override. */
  queueTimeoutMs?: number
}

export type ProviderChatResult = CanonicalChatResponse | AsyncIterable<CanonicalStreamEvent>

export interface ProviderImageArgs {
  account: Account
  upstreamModel: string
  request: CanonicalImageRequest
  signal: AbortSignal
}

export type AuthCheck =
  | { state: 'live' }
  | { state: 'present' }
  | { state: 'invalid'; reason: string }
  | { state: 'unknown'; reason: string }

export interface AccountProbe {
  auth: AuthCheck
  quota: AccountQuota | null
}

export abstract class BaseProvider {
  abstract readonly vendor: Vendor
  abstract readonly kind: ProviderKind

  /** Whether this provider can serve `/v1/images/*`. */
  readonly supportsImages: boolean = false

  /** Whether this provider can serve image-modality routes through chat (`generateContent`). */
  supportsImageChat(_upstreamModel: string): boolean {
    return false
  }

  /** Why this vendor may not be used on this server; null when enabled. */
  refuseVendor(): string | null {
    return null
  }

  /** Throws `permission_denied` (403) when disabled by server policy. */
  assertEnabled(): void {
    const refusal = this.refuseVendor()
    if (refusal !== null) throw new GatewayError('permission_denied', refusal)
  }

  /** Pure request capability refusal (tools, built-in limits, output contract); null when supported. */
  abstract refuseRequest(request: CanonicalChatRequest): string | null

  /** Combined server-policy + request-capability check for route target filtering. */
  refuseTarget(request: CanonicalChatRequest): string | null {
    const disabled = this.refuseVendor()
    return disabled === null ? this.refuseRequest(request) : disabled
  }

  abstract executeChat(args: ProviderChatArgs): Promise<ProviderChatResult>

  executeImage(_args: ProviderImageArgs): Promise<CanonicalImageResponse> {
    return Promise.reject(new GatewayError('internal_error', `${this.vendor} does not generate images`))
  }

  /** Pure upstream credential/quota check without database persistence. */
  abstract probe(account: ProviderAccount, signal?: AbortSignal): Promise<AccountProbe>
}
