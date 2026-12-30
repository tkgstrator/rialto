/**
 * What the PostgreSQL 17 integration tests share: a database that is known to
 * be for tests, emptied before each of them.
 *
 * Skipped cleanly when TEST_DATABASE_URL is unset so unit-only runs do not
 * require a local Postgres instance.
 */
import { afterAll, beforeAll, beforeEach, describe } from 'bun:test'
import { readEnv } from '@/core/env'
import { disconnectPrisma, getPrismaClient } from '@/db/client'
import { assertSafeTestDatabaseUrl } from '../../e2e/db-guard'

const testDatabaseUrl = readEnv('TEST_DATABASE_URL')

export const requireUrl = (): string => {
  if (testDatabaseUrl === undefined) throw new Error('TEST_DATABASE_URL is not set')
  return testDatabaseUrl
}

export const describePostgres = (name: string, tests: () => void): void => {
  describe.skipIf(testDatabaseUrl === undefined)(name, () => {
    const savedDatabaseUrl = process.env.DATABASE_URL

    // The preload (__tests__/setup.ts) has already compared the URL with the
    // developer's DATABASE_URL and replaced that, so only the name is left.
    beforeAll(async () => {
      assertSafeTestDatabaseUrl(requireUrl())
      await disconnectPrisma()
      process.env.DATABASE_URL = requireUrl()
    })

    afterAll(async () => {
      await disconnectPrisma()
      if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = savedDatabaseUrl
    })

    beforeEach(async () => {
      assertSafeTestDatabaseUrl(requireUrl())
      const prisma = getPrismaClient()
      await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "AccountQuotaSnapshot", "RequestLog", "ModelRouteTarget", "ModelRoute", "AccessToken", "Account" CASCADE'
      )
    })

    tests()
  })
}

/**
 * Bun before 1.5 takes only a real Promise for `rejects`, and Prisma's are
 * lookalikes that start their query when they are first awaited.
 */
export const settled = <T>(query: PromiseLike<T>): Promise<T> => Promise.resolve(query)
