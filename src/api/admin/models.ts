/**
 * /models: the model names clients may ask for, and who serves each one.
 *
 * A route's targets are edited as one list: a PATCH that names `targets`
 * replaces them all, in a single write.
 */
import { Hono } from 'hono'
import { z } from 'zod'
import { bareModelName } from '@/core/auth'
import { GatewayError } from '@/core/ir'
import { getPrismaClient } from '@/db/client'
import type { ModelRoute, ModelRouteTarget, Prisma, Vendor } from '@/generated/prisma/client'
import { type AdminAccountStore, PrioritySchema } from './accounts'
import { found, parseBody } from './tokens'

// --------------------------------------------------------------- schemas

const VENDORS = [
  'anthropic',
  'openai',
  'gemini',
  'openai_compat',
  'claude_cli',
  'codex_cli',
  'agy_cli'
] as const satisfies readonly Vendor[]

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

const RoutePatchSchema = RouteFieldsSchema.partial()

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
  create: (data: RouteData) => Promise<RouteRecord>
  update: (id: string, data: Partial<RouteData>) => Promise<RouteRecord>
  remove: (id: string) => Promise<boolean>
}

const withTargets = {
  targets: { orderBy: [{ priority: 'asc' }, { vendor: 'asc' }, { upstreamModel: 'asc' }] }
} satisfies Prisma.ModelRouteInclude

// Prisma runs a nested write in one transaction, so a route is never seen
// with its old targets gone and the new ones not yet there.
const replaceTargets = (targets: TargetData[] | undefined) =>
  targets === undefined ? {} : { targets: { deleteMany: {}, create: targets } }

export const prismaModelRouteStore: ModelRouteStore = {
  list: () => getPrismaClient().modelRoute.findMany({ include: withTargets, orderBy: { modelName: 'asc' } }),
  find: (id) => getPrismaClient().modelRoute.findUnique({ where: { id }, include: withTargets }),
  create: ({ targets, ...data }) =>
    getPrismaClient().modelRoute.create({ data: { ...data, targets: { create: targets } }, include: withTargets }),
  update: (id, { targets, ...data }) =>
    getPrismaClient().modelRoute.update({
      where: { id },
      data: { ...data, ...replaceTargets(targets) },
      include: withTargets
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
  targets: [...route.targets]
    .sort((a, b) => a.priority - b.priority)
    .map((target) => ({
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
  accounts: Pick<AdminAccountStore, 'find'>,
  targets: TargetData[],
  existing: RouteRecord['targets']
): Promise<void> => {
  const kept = new Set(existing.map((target) => JSON.stringify([target.vendor, target.accountId])))
  for (const { vendor, accountId } of targets) {
    if (accountId === null || kept.has(JSON.stringify([vendor, accountId]))) continue
    const account = await accounts.find(accountId)
    if (account === null || account.vendor !== vendor) {
      throw new GatewayError('invalid_request', `targets: no ${vendor} account with id ${accountId}`)
    }
  }
}

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002'

const assertUniqueModelName = async (store: ModelRouteStore, modelName: string, excludeId?: string): Promise<void> => {
  const routes = await store.list()
  const conflict = routes.some((route) => route.id !== excludeId && bareModelName(route.modelName) === modelName)
  if (conflict) throw new GatewayError('conflict', 'That model name is already in use.')
}

export const createModelRoutes = (store: ModelRouteStore, accounts: Pick<AdminAccountStore, 'find'>): Hono => {
  const app = new Hono()

  app.get('/', async (c) => c.json({ models: (await store.list()).map(toRouteView) }))

  app.post('/', async (c) => {
    const input = await parseBody(c, RouteCreateSchema)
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
    const patch = await parseBody(c, RoutePatchSchema)
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'model route')
    if (patch.targets !== undefined) await assertPinsMatch(accounts, patch.targets, existing.targets)
    if (patch.modelName !== undefined) await assertUniqueModelName(store, patch.modelName, id)
    try {
      return c.json({ model: toRouteView(await store.update(id, patch)) })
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
