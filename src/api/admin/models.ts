/**
 * /models: the model names clients may ask for, and who serves each one.
 *
 * A route's targets are edited as one list: a PATCH that names `targets`
 * replaces them all, in a single write.
 */
import { Hono } from 'hono'
import { z } from 'zod'
import { GatewayError } from '@/core/ir'
import { bareModelName } from '@/core/model-name'
import { compareTargets, TARGET_ORDER_BY } from '@/core/target-order'
import { VENDORS } from '@/core/vendors'
import { getPrismaClient } from '@/db/client'
import { getProvider } from '@/gateway/providers'
import type { ModelRoute, ModelRouteTarget, Prisma } from '@/generated/prisma/client'
import { PrioritySchema } from './account-schemas'
import type { AdminAccountStore } from './accounts'
import { ExpectedVersionSchema, found, isUniqueViolation, parseBody, unlessStale } from './tokens'

// --------------------------------------------------------------- schemas

const ModelNameSchema = z.string().trim().nonempty().max(200)
const CanonicalModelNameSchema = ModelNameSchema.transform(bareModelName)

const TargetSchema = z.strictObject({
  vendor: z.enum(VENDORS),
  accountId: z.string().nonempty().nullable().default(null),
  upstreamModel: ModelNameSchema,
  priority: PrioritySchema.default(100),
  enabled: z.boolean().default(true)
})

const TargetsSchema = z
  .array(TargetSchema)
  .min(1, 'a model needs at least one target')
  .max(50)
  .refine(
    (targets) =>
      new Set(targets.map((target) => JSON.stringify([target.vendor, target.upstreamModel]))).size === targets.length,
    'each vendor and upstream model may appear only once'
  )

const PriceSchema = z.number().nonnegative().max(1_000_000).nullable()

const RouteFieldsSchema = z.strictObject({
  modelName: CanonicalModelNameSchema,
  modality: z.enum(['chat', 'image']),
  supportsTools: z.boolean(),
  enabled: z.boolean(),
  inputPer1M: PriceSchema,
  outputPer1M: PriceSchema,
  targets: TargetsSchema
})

const RouteCreateSchema = RouteFieldsSchema.extend({
  modality: RouteFieldsSchema.shape.modality.default('chat'),
  supportsTools: z.boolean().default(true),
  enabled: z.boolean().default(true),
  inputPer1M: PriceSchema.default(null),
  outputPer1M: PriceSchema.default(null)
})

const RoutePatchSchema = RouteFieldsSchema.partial().extend({ expectedVersion: ExpectedVersionSchema })

export type ModelCreateInput = z.input<typeof RouteCreateSchema>
export type ModelPatchInput = z.input<typeof RoutePatchSchema>

// ----------------------------------------------------------------- store

type TargetData = z.output<typeof TargetSchema>

export type RouteRecord = Omit<ModelRoute, 'createdAt' | 'updatedAt'> & {
  targets: Omit<ModelRouteTarget, 'routeId'>[]
}

type RouteData = z.output<typeof RouteCreateSchema>

export interface ModelRouteStore {
  list: () => Promise<RouteRecord[]>
  find: (id: string) => Promise<RouteRecord | null>
  findByName: (modelName: string) => Promise<RouteRecord | null>
  create: (data: RouteData) => Promise<RouteRecord>
  /** Null when the route is no longer at `expectedVersion`. */
  update: (id: string, data: Partial<RouteData>, expectedVersion: number) => Promise<RouteRecord | null>
  remove: (id: string) => Promise<boolean>
}

export type AccountLookup = Pick<AdminAccountStore, 'findMany'>

const withTargets = { targets: { orderBy: TARGET_ORDER_BY } } satisfies Prisma.ModelRouteInclude

// Prisma runs a nested write in one transaction, so a route is never seen
// with its old targets gone and the new ones not yet there.
const replaceTargets = (targets: TargetData[] | undefined) =>
  targets === undefined ? {} : { targets: { deleteMany: {}, create: targets } }

export const prismaModelRouteStore: ModelRouteStore = {
  list: () => getPrismaClient().modelRoute.findMany({ include: withTargets, orderBy: { modelName: 'asc' } }),
  find: (id) => getPrismaClient().modelRoute.findUnique({ where: { id }, include: withTargets }),
  findByName: (modelName) => {
    const canonical = bareModelName(modelName)
    return getPrismaClient().modelRoute.findFirst({
      where: { modelName: { in: [canonical, `models/${canonical}`] } },
      include: withTargets
    })
  },
  create: ({ targets, ...data }) =>
    getPrismaClient().modelRoute.create({ data: { ...data, targets: { create: targets } }, include: withTargets }),
  update: (id, { targets, ...data }, expectedVersion) =>
    getPrismaClient().$transaction(async (tx) => {
      // First, and on its own: this locks the row, so that a concurrent edit
      // waits here and then finds the version gone, before it touches a target.
      const { count } = await tx.modelRoute.updateMany({
        where: { id, version: expectedVersion },
        data: { version: { increment: 1 } }
      })
      if (count === 0) return null
      return tx.modelRoute.update({
        where: { id },
        data: { ...data, ...replaceTargets(targets) },
        include: withTargets
      })
    }),
  remove: async (id) => (await getPrismaClient().modelRoute.deleteMany({ where: { id } })).count > 0
}

// ---------------------------------------------------------------- routes

const toRouteView = (route: RouteRecord) => ({
  id: route.id,
  modelName: route.modelName,
  enabled: route.enabled,
  modality: route.modality,
  supportsTools: route.supportsTools,
  inputPer1M: route.inputPer1M,
  outputPer1M: route.outputPer1M,
  version: route.version,
  targets: [...route.targets].sort(compareTargets).map((target) => ({
    id: target.id,
    vendor: target.vendor,
    accountId: target.accountId,
    upstreamModel: target.upstreamModel,
    priority: target.priority,
    enabled: target.enabled
  }))
})

/**
 * A new pin must name an account of the target's vendor, or the target could
 * never match. A pin already on the route is left alone even when its account
 * is gone, so that such a route can still be edited.
 */
const assertPinsMatch = async (
  accounts: AccountLookup,
  targets: TargetData[],
  existing: RouteRecord['targets']
): Promise<void> => {
  const kept = new Set(existing.map((target) => JSON.stringify([target.vendor, target.accountId])))
  const pinsToCheck = targets.filter(
    (target): target is TargetData & { accountId: string } =>
      target.accountId !== null && !kept.has(JSON.stringify([target.vendor, target.accountId]))
  )
  if (pinsToCheck.length === 0) return
  const uniqueIds = [...new Set(pinsToCheck.map((target) => target.accountId))]
  const foundAccounts = await accounts.findMany(uniqueIds)
  const byId = new Map(foundAccounts.map((account) => [account.id, account]))
  for (const { vendor, accountId } of pinsToCheck) {
    const account = byId.get(accountId)
    if (account === undefined || account.vendor !== vendor) {
      throw new GatewayError('invalid_request', `targets: no ${vendor} account with id ${accountId}`)
    }
  }
}

type ServedRoute = Pick<RouteRecord, 'enabled' | 'modality'> & {
  targets: Pick<TargetData, 'vendor' | 'upstreamModel' | 'enabled'>[]
}

/** Every request to such a route would fail. A disabled one may be saved unfinished. */
const assertImagesServable = ({ enabled, modality, targets }: ServedRoute): void => {
  if (!enabled || modality !== 'image') return
  const isServable = targets.some((target) => {
    const provider = getProvider(target.vendor)
    return target.enabled && (provider.supportsImages || provider.supportsImageChat(target.upstreamModel))
  })
  if (isServable) return
  throw new GatewayError(
    'invalid_request',
    'targets: an image model needs at least one enabled target that can generate images. Enable or add an OpenAI, OpenAI-compatible or Gemini target, or save the model as disabled.'
  )
}

const assertUniqueModelName = async (store: ModelRouteStore, modelName: string, excludeId?: string): Promise<void> => {
  const existing = await store.findByName(modelName)
  if (existing !== null && existing.id !== excludeId) {
    throw new GatewayError('conflict', 'That model name is already in use.')
  }
}

export const createModelRoutes = (store: ModelRouteStore, accounts: AccountLookup): Hono => {
  const app = new Hono()

  app.get('/', async (c) => c.json({ models: (await store.list()).map(toRouteView) }))

  app.post('/', async (c) => {
    const input = await parseBody(c, RouteCreateSchema)
    assertImagesServable(input)
    await assertPinsMatch(accounts, input.targets, [])
    await assertUniqueModelName(store, input.modelName)
    try {
      return c.json({ model: toRouteView(await store.create(input)) }, 201)
    } catch (error) {
      if (isUniqueViolation(error)) throw new GatewayError('conflict', 'That model name is already in use.')
      throw error
    }
  })

  app.patch('/:id', async (c) => {
    const { expectedVersion, ...patch } = await parseBody(c, RoutePatchSchema)
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'model route')
    assertImagesServable({ ...existing, ...patch })
    if (patch.targets !== undefined) await assertPinsMatch(accounts, patch.targets, existing.targets)
    if (patch.modelName !== undefined) await assertUniqueModelName(store, patch.modelName, id)
    try {
      return c.json({ model: toRouteView(unlessStale(await store.update(id, patch, expectedVersion), 'Model route')) })
    } catch (error) {
      if (isUniqueViolation(error)) throw new GatewayError('conflict', 'That model name is already in use.')
      throw error
    }
  })

  app.delete('/:id', async (c) => {
    if (!(await store.remove(c.req.param('id')))) throw new GatewayError('not_found', 'No such model route.')
    return c.json({ deleted: true })
  })

  return app
}
