import { getPrismaClient } from '../db/client'
import { type OpenCodeGoUsageResponse, OpenCodeGoUsageSchema } from '../schemas/api/opencode-go-usage'
import { apiKeyVendorName } from '../shared/custom-provider'
import { OPENCODE_GO_VENDOR } from '../shared/data'

export async function readOpenCodeGoUsage(name: string): Promise<OpenCodeGoUsageResponse | null> {
  if (apiKeyVendorName(name) !== OPENCODE_GO_VENDOR) return null
  const provider = await getPrismaClient().provider.findUnique({
    where: { name },
    select: { authMode: true, apiKey: true }
  })
  if (provider === null || provider.authMode !== 'api_key') return null
  if (!provider.apiKey?.trim()) return { status: 'missing_key' }

  try {
    const response = await fetch('https://opencode.ai/inference/go/v1/usage', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${provider.apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(7000)
    })
    if (response.status === 401) return { status: 'invalid_key' }
    if (response.status === 403) return { status: 'subscription_required' }
    if (!response.ok) return { status: 'unavailable' }
    const parsed = OpenCodeGoUsageSchema.safeParse(await response.json())
    return parsed.success ? { status: 'ok', ...parsed.data } : { status: 'unavailable' }
  } catch {
    return { status: 'unavailable' }
  }
}
