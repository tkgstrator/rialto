/** Images with an API key account, as the router calls it. See `providers/`. */
import type { CanonicalImageResponse } from '@/core/ir'
import type { ApiKeyVendor } from '@/core/vendors'
import { getApiKeyProvider } from '../providers/api-key-registry'
import type { ProviderImageArgs } from '../providers/base'

export { PartialImageError, type PartialImageResult } from '../providers/image-helpers'

export type ImageExecutorArgs = ProviderImageArgs
export type ImageExecutor = (args: ImageExecutorArgs) => Promise<CanonicalImageResponse>

export const IMAGE_VENDORS = ['openai', 'openai_compat', 'gemini'] as const satisfies ApiKeyVendor[]

export const executeSdkImage: ImageExecutor = async (args) => getApiKeyProvider(args.account.vendor).executeImage(args)
