/**
 * Prisma client singleton (Prisma 7, driver-adapter style).
 *
 * Lazy: an unset DATABASE_URL only blows up when something actually
 * touches the DB. Once instantiated, the same client is reused for the
 * process lifetime so the pg pool isn't torn down per request.
 */
import { PrismaPg } from '@prisma/adapter-pg'
import { readEnv } from '@/core/env'
import { PrismaClient } from '../generated/prisma/client'

// Without these, a database that accepts connections but never answers would
// hold every request open.
const CONNECT_TIMEOUT_MS = 5_000
const QUERY_TIMEOUT_MS = 30_000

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
  const client = new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS
    })
  })
  singleton.client = client
  return client
}
