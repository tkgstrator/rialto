/**
 * /tokens: the credentials issued to clients of the gateway.
 *
 * The plaintext of a token leaves this module exactly twice, in the response
 * that creates it and in the one that rotates it. Every other response is
 * built from an explicit list of fields, so a column added to the table (or
 * the hash that is already there) is never published by accident.
 *
 * The request helpers at the top are shared by the other admin resources.
 */
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { generateAccessToken } from '@/core/crypto'
import { GatewayError } from '@/core/ir'
import { getPrismaClient } from '@/db/client'
import type { AccessToken } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'

// ------------------------------------------------------- shared helpers

const describeIssues = (error: z.ZodError): string =>
  error.issues
    .map((issue) => (issue.path.length === 0 ? issue.message : `${issue.path.join('.')}: ${issue.message}`))
    .join('; ')

export const parseInput = <T extends z.ZodType>(schema: T, input: unknown): z.output<T> => {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new GatewayError('invalid_request', describeIssues(parsed.error))
  return parsed.data
}

export const parseBody = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> => {
  const body: unknown = await c.req.json().catch((cause: unknown) => {
    throw new GatewayError('invalid_request', 'The request body is not valid JSON.', { cause })
  })
  return parseInput(schema, body)
}

/** For actions whose settings are optional: no body means none of them. */
const parseOptionalBody = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> =>
  (await c.req.text()).trim().length === 0 ? parseInput(schema, {}) : parseBody(c, schema)

export const found = <T>(record: T | null, what: string): T => {
  if (record === null) throw new GatewayError('not_found', `No such ${what}.`)
  return record
}

export const isoOrNull = (date: Date | null): string | null => (date === null ? null : date.toISOString())

export const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002'

export const NameSchema = z.string().trim().nonempty().max(100)

/** The version an edit was based on; the edit is refused when it is outdated. */
export const ExpectedVersionSchema = z.number().int().min(0)

/** The updated record, unless somebody else changed it first. */
export const unlessStale = <T>(record: T | null, what: string): T => {
  if (record === null) throw new GatewayError('conflict', `${what} was modified concurrently; reload and retry.`)
  return record
}

// --------------------------------------------------------------- schemas

const LimitSchema = z.number().int().positive().max(1_000_000_000).nullable()

const TokenFieldsSchema = z.strictObject({
  name: NameSchema,
  restrictModels: z.boolean(),
  allowedModels: z.array(z.string().trim().nonempty().max(200)).max(1000),
  rpmLimit: LimitSchema,
  tpmLimit: LimitSchema,
  expiresAt: z.iso.datetime({ offset: true }).nullable()
})

const TokenCreateSchema = TokenFieldsSchema.extend({
  restrictModels: z.boolean().default(false),
  allowedModels: TokenFieldsSchema.shape.allowedModels.default([]),
  rpmLimit: LimitSchema.default(null),
  tpmLimit: LimitSchema.default(null),
  expiresAt: TokenFieldsSchema.shape.expiresAt.default(null)
})

const TokenPatchSchema = TokenFieldsSchema.extend({ expectedVersion: ExpectedVersionSchema }).partial()

const TokenRotateSchema = z.strictObject({ expectedVersion: ExpectedVersionSchema }).partial()

export type TokenCreateInput = z.input<typeof TokenCreateSchema>
export type TokenPatchInput = z.input<typeof TokenPatchSchema>

// ----------------------------------------------------------------- store

export type TokenRecord = Pick<
  AccessToken,
  | 'id'
  | 'name'
  | 'prefix'
  | 'restrictModels'
  | 'allowedModels'
  | 'rpmLimit'
  | 'tpmLimit'
  | 'expiresAt'
  | 'lastUsedAt'
  | 'requestCount'
  | 'version'
  | 'createdAt'
>

type TokenSettings = Pick<
  AccessToken,
  'name' | 'restrictModels' | 'allowedModels' | 'rpmLimit' | 'tpmLimit' | 'expiresAt'
>

type TokenSecret = Pick<AccessToken, 'tokenHash' | 'prefix'>

type TokenChanges = Partial<TokenSettings & TokenSecret & { rotatedAt: Date }>

export interface TokenStore {
  list: () => Promise<TokenRecord[]>
  find: (id: string) => Promise<TokenRecord | null>
  create: (data: TokenSettings & TokenSecret) => Promise<TokenRecord>
  /** Null when the token is no longer at `expectedVersion`. */
  update: (id: string, data: TokenChanges, expectedVersion?: number) => Promise<TokenRecord | null>
  /** False when there was nothing to delete. */
  remove: (id: string) => Promise<boolean>
}

export const prismaTokenStore: TokenStore = {
  list: () => getPrismaClient().accessToken.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
  find: (id) => getPrismaClient().accessToken.findUnique({ where: { id } }),
  create: (data) => getPrismaClient().accessToken.create({ data }),
  update: async (id, data, expectedVersion) => {
    const nextData = { ...data, version: { increment: 1 } }
    if (expectedVersion === undefined) return getPrismaClient().accessToken.update({ where: { id }, data: nextData })
    return getPrismaClient().$transaction(async (tx) => {
      const { count } = await tx.accessToken.updateMany({ where: { id, version: expectedVersion }, data: nextData })
      return count === 0 ? null : tx.accessToken.findUnique({ where: { id } })
    })
  },
  remove: async (id) => (await getPrismaClient().accessToken.deleteMany({ where: { id } })).count > 0
}

// ---------------------------------------------------------------- routes

const toTokenView = (token: TokenRecord) => ({
  id: token.id,
  name: token.name,
  prefix: token.prefix,
  restrictModels: token.restrictModels,
  allowedModels: token.allowedModels,
  rpmLimit: token.rpmLimit,
  tpmLimit: token.tpmLimit,
  expiresAt: isoOrNull(token.expiresAt),
  lastUsedAt: isoOrNull(token.lastUsedAt),
  requestCount: token.requestCount,
  version: token.version,
  createdAt: token.createdAt.toISOString()
})

const toExpiry = (value: string | null, nowMs: number): Date | null => {
  if (value === null) return null
  const expiresAt = dayjs(value)
  if (expiresAt.valueOf() <= nowMs) throw new GatewayError('invalid_request', 'expiresAt: must be in the future')
  return expiresAt.toDate()
}

const unique = (values: string[]): string[] => [...new Set(values)]

export const createTokenRoutes = (store: TokenStore, now: () => number): Hono => {
  const app = new Hono()

  app.get('/', async (c) => c.json({ tokens: (await store.list()).map(toTokenView) }))

  app.post('/', async (c) => {
    const input = await parseBody(c, TokenCreateSchema)
    const { plaintext, tokenHash, prefix } = generateAccessToken()
    const record = await store.create({
      ...input,
      allowedModels: unique(input.allowedModels),
      expiresAt: toExpiry(input.expiresAt, now()),
      tokenHash,
      prefix
    })
    c.header('cache-control', 'no-store')
    return c.json({ token: plaintext, accessToken: toTokenView(record) }, 201)
  })

  app.patch('/:id', async (c) => {
    const { allowedModels, expiresAt, expectedVersion, ...fields } = await parseBody(c, TokenPatchSchema)
    const id = c.req.param('id')
    found(await store.find(id), 'access token')
    const changes = {
      ...fields,
      ...(allowedModels === undefined ? {} : { allowedModels: unique(allowedModels) }),
      ...(expiresAt === undefined ? {} : { expiresAt: toExpiry(expiresAt, now()) })
    }
    const record = unlessStale(await store.update(id, changes, expectedVersion), 'Access token')
    return c.json({ accessToken: toTokenView(record) })
  })

  app.post('/:id/rotate', async (c) => {
    const { expectedVersion } = await parseOptionalBody(c, TokenRotateSchema)
    const id = c.req.param('id')
    found(await store.find(id), 'access token')
    const { plaintext, tokenHash, prefix } = generateAccessToken()
    const changes = { tokenHash, prefix, rotatedAt: dayjs(now()).toDate() }
    const record = unlessStale(await store.update(id, changes, expectedVersion), 'Access token')
    c.header('cache-control', 'no-store')
    return c.json({ token: plaintext, accessToken: toTokenView(record) })
  })

  app.delete('/:id', async (c) => {
    if (!(await store.remove(c.req.param('id')))) throw new GatewayError('not_found', 'No such access token.')
    return c.json({ deleted: true })
  })

  return app
}
