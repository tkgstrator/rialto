/**
 * Prisma client singleton (Prisma 7, driver-adapter style).
 *
 * Lazy: an unset DATABASE_URL only blows up when something actually
 * touches the DB. Once instantiated, the same client is reused for the
 * process lifetime so the pg pool isn't torn down per request.
 */
import { PrismaPg } from '@prisma/adapter-pg'
import { z } from 'zod'
import { readEnv } from '@/core/env'
import { PrismaClient } from '../generated/prisma/client'

// Without these, a database that accepts connections but never answers would
// hold every request open.
const CONNECT_TIMEOUT_MS = 5_000
const QUERY_TIMEOUT_MS = 30_000
const STATEMENT_TIMEOUT_MS = 25_000
const LOCK_TIMEOUT_MS = 5_000
const DEFAULT_POOL_MAX = 20
const APPLICATION_NAME = 'rialto'

const PoolMaxSchema = z.coerce.number().int().min(1).max(200)

const readPoolMax = (): number => {
  const raw = readEnv('RIALTO_DB_POOL_MAX')
  if (raw === undefined) return DEFAULT_POOL_MAX
  const parsed = PoolMaxSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`RIALTO_DB_POOL_MAX must be an integer between 1 and 200, got "${raw}"`)
  }
  return parsed.data
}

export interface PrismaClientOverrides {
  max?: number
  statementTimeoutMs?: number
  lockTimeoutMs?: number
  queryTimeoutMs?: number
  connectionTimeoutMs?: number
  applicationName?: string
}

export function createPrismaClient(connectionString: string, overrides: PrismaClientOverrides = {}): PrismaClient {
  const max = overrides.max === undefined ? readPoolMax() : overrides.max
  const statementTimeout =
    overrides.statementTimeoutMs === undefined ? STATEMENT_TIMEOUT_MS : overrides.statementTimeoutMs
  const lockTimeout = overrides.lockTimeoutMs === undefined ? LOCK_TIMEOUT_MS : overrides.lockTimeoutMs
  const queryTimeout = overrides.queryTimeoutMs === undefined ? QUERY_TIMEOUT_MS : overrides.queryTimeoutMs
  const connectionTimeout =
    overrides.connectionTimeoutMs === undefined ? CONNECT_TIMEOUT_MS : overrides.connectionTimeoutMs
  const applicationName = overrides.applicationName === undefined ? APPLICATION_NAME : overrides.applicationName

  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      max,
      application_name: applicationName,
      connectionTimeoutMillis: connectionTimeout,
      query_timeout: queryTimeout,
      statement_timeout: statementTimeout,
      lock_timeout: lockTimeout
    })
  })
}

const singleton: { client: PrismaClient | null } = { client: null }

export function getPrismaClient(): PrismaClient {
  if (singleton.client !== null) return singleton.client
  const connectionString = readEnv('DATABASE_URL')
  if (connectionString === undefined) {
    throw new Error(
      'DATABASE_URL is not set. Rialto keeps accounts, routes and access tokens in Postgres; ' +
        'start the postgres service via .devcontainer/compose.yaml and copy .env.example to .env.'
    )
  }
  const client = createPrismaClient(connectionString)
  singleton.client = client
  return client
}

export async function disconnectPrisma(): Promise<void> {
  const client = singleton.client
  if (client === null) return
  singleton.client = null
  await client.$disconnect()
}
