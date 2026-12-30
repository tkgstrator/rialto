/** Adjusting a canonical request to the vendor about to receive it. See `providers/`. */
import type { CanonicalChatRequest } from '@/core/ir'
import type { Vendor } from '@/generated/prisma/client'
import { getProvider } from '../providers'
import { getApiKeyProvider } from '../providers/api-key-registry'

export { hasStopSequences, withoutEncryptedReasoning } from '../providers/api-key-base'

/** Why `vendor` cannot answer on the terms the client asked for; null when it can. */
export const requestRefusal = (request: CanonicalChatRequest, vendor: Vendor): string | null =>
  getProvider(vendor).refuseRequest(request)

export const prepareRequest = (request: CanonicalChatRequest, vendor: Vendor): CanonicalChatRequest =>
  getApiKeyProvider(vendor).prepareRequest(request)
