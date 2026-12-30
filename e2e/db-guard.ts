import { parse } from 'pg-connection-string'

const SAFE_TEST_DB_NAME_RE = /^(?:test|.+[_-]test|test[_-].+)$/i
const LOOPBACK_HOSTS = new Set(['', 'localhost', '127.0.0.1', '::1'])

export interface NormalizedDbTarget {
  host: string
  port: string
  database: string
}

export const readStringEnv = (name: string): string | undefined => {
  const value = process.env[name]
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const normalizeHost = (rawHost: string | null | undefined): string => {
  if (rawHost === null || rawHost === undefined) return 'localhost'
  const cleaned = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  return LOOPBACK_HOSTS.has(cleaned) ? 'localhost' : cleaned
}

const normalizePort = (rawPort: string | null | undefined, envLabel: string): string => {
  if (rawPort === null || rawPort === undefined) return '5432'
  const trimmed = rawPort.trim()
  if (trimmed.length === 0) return '5432'
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Refusing to use ${envLabel} with invalid port "${trimmed}".`)
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Refusing to use ${envLabel} with out-of-range port "${trimmed}".`)
  }
  return String(parsed)
}

const extractDatabaseName = (rawDatabase: string | null | undefined): string => {
  if (rawDatabase === null || rawDatabase === undefined) return ''
  return rawDatabase.trim()
}

const resolveEffectiveDevDatabase = (
  rawDatabase: string | null | undefined,
  rawUser: string | null | undefined
): string => {
  const explicit = extractDatabaseName(rawDatabase)
  if (explicit.length > 0) return explicit
  const userDefault = extractDatabaseName(rawUser)
  if (userDefault.length > 0) return userDefault
  return ''
}

export const parseNormalizedDbTarget = (connectionString: string, envLabel: string): NormalizedDbTarget => {
  const parsed = parse(connectionString)
  const database = extractDatabaseName(parsed.database)
  if (database.length === 0) {
    throw new Error(`Refusing to use ${envLabel} without an explicit database name.`)
  }
  return {
    host: normalizeHost(parsed.host),
    port: normalizePort(parsed.port, envLabel),
    database
  }
}

export const isSameDbTarget = (left: NormalizedDbTarget, right: NormalizedDbTarget): boolean =>
  left.host === right.host && left.port === right.port && left.database === right.database

export const assertSafeTestDatabaseUrl = (testUrl: string, databaseUrl?: string): string => {
  const testTarget = parseNormalizedDbTarget(testUrl, 'TEST_DATABASE_URL')
  if (!SAFE_TEST_DB_NAME_RE.test(testTarget.database)) {
    throw new Error(
      `Refusing to mutate non-test database "${testTarget.database}" in test suite; database name must match /^(?:test|.+[_-]test|test[_-].+)$/i`
    )
  }
  if (databaseUrl !== undefined && databaseUrl.trim().length > 0) {
    const devParsed = parse(databaseUrl)
    const devDatabase = resolveEffectiveDevDatabase(devParsed.database, devParsed.user)
    if (devDatabase.length === 0) {
      throw new Error(
        'Cannot establish DATABASE_URL target identity (missing database and user) — refusing to run destructive test cleanup.'
      )
    }
    const devTarget: NormalizedDbTarget = {
      host: normalizeHost(devParsed.host),
      port: normalizePort(devParsed.port, 'DATABASE_URL'),
      database: devDatabase
    }
    if (isSameDbTarget(testTarget, devTarget)) {
      throw new Error(
        `TEST_DATABASE_URL resolves to the same database target (${testTarget.host}:${testTarget.port}/${testTarget.database}) as DATABASE_URL — refusing to run against the dev DB.`
      )
    }
  }
  return testTarget.database
}

export const resolveTestDatabaseUrl = (): string => {
  const testUrl = readStringEnv('TEST_DATABASE_URL')
  if (testUrl === undefined) {
    throw new Error('TEST_DATABASE_URL is required to run Playwright E2E tests (DATABASE_URL fallback is disabled).')
  }
  assertSafeTestDatabaseUrl(testUrl, readStringEnv('DATABASE_URL'))
  return testUrl
}
