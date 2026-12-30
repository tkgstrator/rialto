import { createHash, randomBytes, randomUUID } from 'node:crypto'
import dayjs from 'dayjs'
import { Pool } from 'pg'
import { expect, type Page } from 'playwright/test'
import { assertSafeTestDatabaseUrl, readStringEnv, resolveTestDatabaseUrl } from './db-guard'
import { E2E_OWNED_HOME_ENV, isOwnedE2eHome } from './home-guard'

export {
  type ErrorTracker,
  type ExpectedHttpFailure,
  type ExpectedRequestFailure,
  type TrackErrorOptions,
  trackUnexpectedErrors
} from './error-tracker'
export { assertSafeTestDatabaseUrl }

const envAdminToken = readStringEnv('RIALTO_ADMIN_TOKEN')
export const E2E_ADMIN_TOKEN = envAdminToken === undefined ? 'e2e-admin-secret-token' : envAdminToken

export const getE2eDataDir = (): string => {
  const dir = readStringEnv(E2E_OWNED_HOME_ENV)
  if (dir === undefined || !isOwnedE2eHome(dir)) {
    throw new Error(
      `${E2E_OWNED_HOME_ENV} is not set to a sentinel-owned E2E home directory — playwright.config.ts must initialize it.`
    )
  }
  return dir
}

const poolState: { pool: Pool | null } = { pool: null }

const getPool = (): Pool => {
  if (poolState.pool === null) {
    poolState.pool = new Pool({ connectionString: resolveTestDatabaseUrl(), max: 4 })
  }
  return poolState.pool
}

export const closeDbPool = async (): Promise<void> => {
  if (poolState.pool === null) return
  const current = poolState.pool
  poolState.pool = null
  await current.end()
}

export const resetDatabase = async (): Promise<void> => {
  resolveTestDatabaseUrl()
  await getPool().query(
    'TRUNCATE TABLE "AccountQuotaSnapshot", "RequestLog", "ModelRouteTarget", "ModelRoute", "AccessToken", "Account" CASCADE'
  )
}

export interface SeedAccountInput {
  id?: string
  name: string
  vendor?: 'anthropic' | 'openai' | 'gemini' | 'openai_compat' | 'claude_cli' | 'codex_cli' | 'agy_cli'
  kind?: 'api_key' | 'cli_harness'
  baseUrl?: string | null
  authStatus?: 'unknown' | 'live' | 'invalid'
  enabled?: boolean
  priority?: number
}

export const seedAccount = async (input: SeedAccountInput): Promise<{ id: string; name: string }> => {
  const id = input.id === undefined ? randomUUID() : input.id
  const kind = input.kind === undefined ? 'api_key' : input.kind
  const vendor = input.vendor === undefined ? 'openai_compat' : input.vendor
  const baseUrl = input.baseUrl === undefined ? 'http://127.0.0.1:19999/v1' : input.baseUrl
  const authStatus = input.authStatus === undefined ? 'live' : input.authStatus
  const enabled = input.enabled === undefined ? true : input.enabled
  const priority = input.priority === undefined ? 100 : input.priority
  const now = dayjs().toDate()

  await getPool().query(
    `INSERT INTO "Account" ("id", "name", "kind", "vendor", "enabled", "priority", "baseUrl", "authStatus", "consecutiveFailures", "version", "createdAt", "updatedAt")
     VALUES ($1, $2, $3::"AccountKind", $4::"Vendor", $5, $6, $7, $8::"AuthStatus", 0, 0, $9, $9)`,
    [id, input.name, kind, vendor, enabled, priority, baseUrl, authStatus, now]
  )
  return { id, name: input.name }
}

export interface SeedModelRouteInput {
  modelName: string
  vendor?: 'anthropic' | 'openai' | 'gemini' | 'openai_compat'
  accountId?: string | null
  upstreamModel: string
  inputPer1M?: number | null
  outputPer1M?: number | null
}

export const seedModelRoute = async (input: SeedModelRouteInput): Promise<{ id: string; modelName: string }> => {
  const routeId = randomUUID()
  const targetId = randomUUID()
  const vendor = input.vendor === undefined ? 'openai_compat' : input.vendor
  const accountId = input.accountId === undefined ? null : input.accountId
  const inputPer1M = input.inputPer1M === undefined ? 2 : input.inputPer1M
  const outputPer1M = input.outputPer1M === undefined ? 8 : input.outputPer1M
  const now = dayjs().toDate()

  await getPool().query(
    `INSERT INTO "ModelRoute" ("id", "modelName", "enabled", "modality", "supportsTools", "inputPer1M", "outputPer1M", "createdAt", "updatedAt")
     VALUES ($1, $2, true, 'chat'::"Modality", true, $3, $4, $5, $5)`,
    [routeId, input.modelName, inputPer1M, outputPer1M, now]
  )
  await getPool().query(
    `INSERT INTO "ModelRouteTarget" ("id", "routeId", "vendor", "accountId", "upstreamModel", "priority", "enabled")
     VALUES ($1, $2, $3::"Vendor", $4, $5, 100, true)`,
    [targetId, routeId, vendor, accountId, input.upstreamModel]
  )
  return { id: routeId, modelName: input.modelName }
}

export interface SeededToken {
  id: string
  name: string
  prefix: string
  plaintext: string
}

export const seedAccessToken = async (
  name: string,
  options: { restrictModels?: boolean; allowedModels?: string[] } = {}
): Promise<SeededToken> => {
  const id = randomUUID()
  const plaintext = `rialto_${randomBytes(32).toString('base64url')}`
  const tokenHash = createHash('sha256').update(plaintext).digest('hex')
  const prefix = plaintext.slice(0, 13)
  const restrictModels = options.restrictModels === true
  const allowedModels = options.allowedModels === undefined ? [] : options.allowedModels
  const now = dayjs().toDate()

  await getPool().query(
    `INSERT INTO "AccessToken" ("id", "name", "tokenHash", "prefix", "restrictModels", "allowedModels", "requestCount", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6::text[], 0, $7, $7)`,
    [id, name, tokenHash, prefix, restrictModels, allowedModels, now]
  )
  return { id, name, prefix, plaintext }
}

export interface SeedRequestLogInput {
  accessTokenId: string | null
  accountId: string | null
  vendor?: 'anthropic' | 'openai' | 'gemini' | 'openai_compat'
  requestedModel: string
  upstreamModel: string
  status?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  costUsd?: number | null
  durationMs?: number
  errorCode?: string | null
  isTerminal?: boolean
  createdAt?: Date
}

const buildRequestLogValues = (row: SeedRequestLogInput): unknown[] => {
  const {
    accessTokenId,
    accountId,
    vendor = 'openai_compat',
    requestedModel,
    upstreamModel,
    status = 200,
    inputTokens = 100,
    outputTokens = 50,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    costUsd = 0.0042,
    durationMs = 240,
    errorCode = null,
    isTerminal = true,
    createdAt = dayjs().toDate()
  } = row
  return [
    randomUUID(),
    accessTokenId,
    accountId,
    vendor,
    requestedModel,
    upstreamModel,
    status,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    durationMs,
    errorCode,
    isTerminal,
    createdAt
  ]
}

export const seedRequestLogs = async (rows: readonly SeedRequestLogInput[]): Promise<void> => {
  for (const row of rows) {
    await getPool().query(
      `INSERT INTO "RequestLog" (
         "id", "accessTokenId", "accountId", "vendor", "requestedModel", "upstreamModel",
         "surface", "modality", "status", "failoverCount", "inputTokens", "outputTokens",
         "cacheReadTokens", "cacheWriteTokens", "costUsd", "durationMs", "errorCode", "isTerminal", "createdAt"
       )
       VALUES ($1, $2, $3, $4::"Vendor", $5, $6, 'openai-chat', 'chat'::"Modality", $7, 0, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      buildRequestLogValues(row)
    )
  }
}

export const signInAsAdmin = async (page: Page, token: string = E2E_ADMIN_TOKEN): Promise<void> => {
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Rialto' })).toBeVisible()
  await page.getByLabel('Enter RIALTO_ADMIN_TOKEN').fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible()
}
