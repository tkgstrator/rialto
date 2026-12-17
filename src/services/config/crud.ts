/**
 * Single-record provider / model CRUD helpers used by the REST API
 * routes. Each mutation runs in its own transaction, then triggers a
 * disk sync + llms-context reset so the changes take effect without a
 * server restart.
 */

import { randomUUID } from 'node:crypto'
import { type Provider, ProviderSchema } from '@/schemas/domain/provider'
import { getPrismaClient } from '../../db/client'
import { ModelTestStatus, type PrismaClient } from '../../generated/prisma/client'
import { resetLlmsContext } from '../../llms'
import type { ScrapedPriceEntry } from '../../vendors/base'
import { captureModelCapabilities } from '../model-capability-service'
import { applyProviderRow } from './apply'
import { toProvider } from './compose'
import { syncToConfigFile } from './sync-to-disk'

export async function getProviders(prisma: PrismaClient = getPrismaClient()): Promise<Provider[]> {
  const providers = await prisma.provider.findMany({
    include: {
      // Ordered for the same reason subscriptionAccounts is: a relation
      // with no orderBy comes back in whatever order Postgres feels like,
      // and an UPDATE moves the row. Toggling a model on the Providers
      // screen therefore reshuffled the table under the operator's
      // cursor. createdAt is the seed/insert order the UI was built
      // around; name breaks the ties, because a createMany batch stamps
      // every row with the same instant.
      models: { orderBy: [{ createdAt: 'asc' }, { name: 'asc' }], include: { capability: true } },
      subscriptionAccounts: { orderBy: { createdAt: 'asc' } }
    },
    orderBy: { createdAt: 'asc' }
  })
  return providers.map(toProvider)
}

export async function upsertProvider(
  incoming: Provider,
  addApiKey = false,
  prices: readonly ScrapedPriceEntry[] = []
): Promise<{ provider: Provider; warnings: string[] }> {
  // Parse to fill in defaults (e.g. `enabled`) and to keep external
  // callers honest. ProviderSchema rejects anything off-shape — the
  // public API routes already pre-parse, this is belt-and-suspenders.
  let parsed = ProviderSchema.parse(incoming)
  const warnings: string[] = []
  const prisma = getPrismaClient()
  await prisma.$transaction(async (tx) => {
    if (addApiKey) {
      // Reserve the canonical ID atomically. Concurrent adds get distinct rows.
      const reserved = await tx.provider.createMany({
        data: { name: parsed.name, apiBaseUrl: parsed.api_base_url },
        skipDuplicates: true
      })
      if (reserved.count === 0) {
        const id = randomUUID().replaceAll('-', '')
        parsed = {
          ...parsed,
          name: `${parsed.name}-key-${id}`,
          display_name: parsed.name === 'anthropic' ? null : `${parsed.display_name || parsed.name} · ${id.slice(0, 6)}`
        }
      }
    }
    // Fetch the pre-image only for THIS provider (the row-level helper
    // needs the prior model.enabled map for its enabled-flip
    // reconciliation). Do NOT call applyProviders here — that path
    // starts with deleteRemovedProviders, which sees the single-element
    // incoming list and deletes every other provider (and their
    // SubAccount rows via onDelete: Cascade) as "no longer listed".
    // That cascade wiped OAuth credentials on a routine PATCH before
    // this was split.
    const prevProvider = await tx.provider.findUnique({
      where: { name: parsed.name },
      include: { models: true }
    })
    await applyProviderRow(
      tx,
      parsed,
      prevProvider ?? undefined,
      warnings,
      new Map(prices.map((model) => [model.apiId, model]))
    )
  })
  await syncToConfigFile()
  resetLlmsContext()
  const p = await prisma.provider.findUniqueOrThrow({
    where: { name: parsed.name },
    include: { models: { include: { capability: true } }, subscriptionAccounts: { orderBy: { createdAt: 'asc' } } }
  })
  return { provider: toProvider(p), warnings }
}

export async function updateProviderConnection(
  name: string,
  input: { displayName?: string | null; apiBaseUrl?: string }
): Promise<'updated' | 'missing' | 'subscription'> {
  const result = await getPrismaClient().$transaction(async (tx) => {
    const provider = await tx.provider.findUnique({ where: { name } })
    if (provider === null) return 'missing'
    const apiBaseUrl = input.apiBaseUrl
    if (apiBaseUrl !== undefined && provider.authMode === 'subscription') return 'subscription'
    const endpointChanged = apiBaseUrl !== undefined && apiBaseUrl !== provider.apiBaseUrl
    await tx.provider.update({
      where: { id: provider.id, authMode: provider.authMode },
      data: endpointChanged ? { ...input, organizationId: null, workspaceId: null, projectId: null } : input
    })
    if (endpointChanged) {
      await tx.model.updateMany({
        where: { providerId: provider.id },
        data: { testStatus: ModelTestStatus.unknown, testCheckedAt: null, testPassedAt: null, testError: null }
      })
    }
    return 'updated'
  })
  if (result === 'updated') {
    await syncToConfigFile()
    resetLlmsContext()
  }
  return result
}

// Deleting a provider cascades to its models, capabilities and
// subscription accounts through the schema's onDelete rules.
export async function deleteProviderByName(name: string): Promise<void> {
  const prisma = getPrismaClient()
  await prisma.$transaction(async (tx) => {
    const p = await tx.provider.findUnique({ where: { name } })
    if (!p) throw new Error(`Provider "${name}" not found`)
    await tx.provider.delete({ where: { id: p.id } })
  })
  await syncToConfigFile()
  resetLlmsContext()
}

export async function setModelEnabled(providerName: string, modelName: string, enabled: boolean): Promise<void> {
  const prisma = getPrismaClient()
  const model = await prisma.model.findFirst({
    where: { name: modelName, provider: { name: providerName } }
  })
  if (!model) throw new Error(`Model "${modelName}" not found under provider "${providerName}"`)
  const flipped = model.enabled !== enabled
  await prisma.model.update({
    where: { id: model.id },
    data: {
      enabled,
      ...(flipped
        ? { testStatus: ModelTestStatus.unknown, testCheckedAt: null, testPassedAt: null, testError: null }
        : {})
    }
  })
  await syncToConfigFile()
  resetLlmsContext()
  // A model switched on is one a request can now reach: record what it
  // accepts if that is still unknown. In the background — the probe is a
  // dozen upstream calls, and the toggle should not wait on them.
  if (enabled) void captureModelCapabilities()
}

// Per-model effort override, including the local Auto policy sentinel.
// `null` clears the override, restoring the vendor default. Consumed at
// unified-request build time in src/llms/request-effort-override.ts.
export async function setModelReasoningEffort(
  providerName: string,
  modelName: string,
  reasoningEffort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'auto' | null
): Promise<void> {
  const prisma = getPrismaClient()
  const model = await prisma.model.findFirst({
    where: { name: modelName, provider: { name: providerName } }
  })
  if (!model) throw new Error(`Model "${modelName}" not found under provider "${providerName}"`)
  if (model.reasoningEffort === reasoningEffort) return
  await prisma.model.update({ where: { id: model.id }, data: { reasoningEffort } })
  await syncToConfigFile()
  resetLlmsContext()
}
