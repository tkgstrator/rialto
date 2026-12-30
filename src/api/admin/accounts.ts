/**
 * /accounts: the upstream credentials requests are sent with.
 *
 * A stored secret can be replaced but never read back: responses say only
 * whether there is one. CLI harness accounts derive their config directory
 * server-side and expose sign-in, credential upload, and quota probe routes.
 */
import { Hono } from 'hono'
import { z } from 'zod'
import { AccountQuotaSchema } from '@/core/account-pool'
import { encryptSecret } from '@/core/crypto'
import { GatewayError } from '@/core/ir'
import { getPrismaClient } from '@/db/client'
import type {
  HarnessVendor,
  HeadlessLoginVendor,
  LoginInstructions,
  LoginOutcome,
  LoginSessionSnapshot
} from '@/gateway/harnesses'
import type { Account, Vendor } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { type AdminAccountPool, type AdminHarnessService, defaultAdminHarnessService } from './harness-bridge'
import { found, isoOrNull, isUniqueViolation, NameSchema, parseBody } from './tokens'
import { type ApiKeyVendor, originOf, validateBaseUrl } from './url-policy'

// --------------------------------------------------------------- schemas

const API_KEY_VENDORS = ['anthropic', 'openai', 'gemini', 'openai_compat'] as const
const CLI_VENDORS = ['claude_cli', 'codex_cli', 'agy_cli'] as const
const CREDENTIAL_FILE_NAMES: Record<'claude_cli' | 'codex_cli', string> = {
  claude_cli: '.credentials.json',
  codex_cli: 'auth.json'
}

const isApiKeyVendor = (vendor: Vendor): vendor is ApiKeyVendor =>
  API_KEY_VENDORS.some((candidate) => candidate === vendor)

const isCliVendor = (vendor: Vendor): vendor is HarnessVendor => CLI_VENDORS.some((candidate) => candidate === vendor)

const isHeadlessLoginVendor = (vendor: Vendor): vendor is HeadlessLoginVendor =>
  vendor === 'codex_cli' || vendor === 'agy_cli'

export const PrioritySchema = z.number().int().min(0).max(10_000)
const BaseUrlSchema = z.url({ protocol: /^https?$/ })
const SecretSchema = z.string().trim().nonempty().max(8192)

const commonFields = {
  name: NameSchema,
  priority: PrioritySchema.default(100),
  enabled: z.boolean().default(true)
}

const ApiKeyAccountSchema = z.strictObject({
  ...commonFields,
  kind: z.literal('api_key'),
  vendor: z.enum(API_KEY_VENDORS),
  apiKey: SecretSchema,
  baseUrl: BaseUrlSchema.nullable().default(null)
})

const CliAccountSchema = z.strictObject({
  ...commonFields,
  kind: z.literal('cli_harness'),
  vendor: z.enum(CLI_VENDORS)
})

const AccountCreateSchema = z
  .discriminatedUnion('kind', [ApiKeyAccountSchema, CliAccountSchema])
  .refine((input) => !(input.kind === 'api_key' && input.vendor === 'openai_compat' && input.baseUrl === null), {
    path: ['baseUrl'],
    message: 'an OpenAI-compatible account needs a base URL'
  })

const AccountPatchSchema = z
  .strictObject({
    name: NameSchema,
    enabled: z.boolean(),
    priority: PrioritySchema,
    baseUrl: BaseUrlSchema.nullable(),
    secret: SecretSchema,
    expectedVersion: z.number().int().min(0)
  })
  .partial()

const LoginCodeSchema = z.strictObject({
  code: z.string().trim().nonempty().max(4096)
})

const CredentialsInputSchema = z
  .strictObject({
    token: z.string().trim().nonempty().max(8192).optional(),
    filename: z.string().trim().nonempty().max(255).optional(),
    content: z.string().trim().nonempty().max(1_000_000).optional()
  })
  .refine(
    (input) => (input.token !== undefined) !== (input.content !== undefined),
    'Provide either a token or credential file content, not both.'
  )

export type AccountCreateInput = z.input<typeof AccountCreateSchema>
export type AccountPatchInput = z.input<typeof AccountPatchSchema>
export type CredentialsInput = z.input<typeof CredentialsInputSchema>

// ----------------------------------------------------------------- store

export type AccountRecord = Omit<Account, 'createdAt'>

type AccountSettings = Pick<
  Account,
  'name' | 'kind' | 'vendor' | 'enabled' | 'priority' | 'baseUrl' | 'secretEnc' | 'configDir'
>

type AccountChanges = Partial<
  Pick<Account, 'name' | 'enabled' | 'priority' | 'baseUrl' | 'secretEnc'> &
    Pick<Account, 'authStatus' | 'authError' | 'authCheckedAt'>
>

export interface AdminAccountStore {
  /** In selection order as far as the database knows it: priority, then name. */
  list: () => Promise<AccountRecord[]>
  find: (id: string) => Promise<AccountRecord | null>
  findMany: (ids: string[]) => Promise<AccountRecord[]>
  create: (data: AccountSettings) => Promise<AccountRecord>
  update: (id: string, data: AccountChanges, expectedVersion?: number) => Promise<AccountRecord | null>
  remove: (id: string) => Promise<boolean>
}

export const prismaAdminAccountStore: AdminAccountStore = {
  list: () => getPrismaClient().account.findMany({ orderBy: [{ priority: 'asc' }, { name: 'asc' }] }),
  find: (id) => getPrismaClient().account.findUnique({ where: { id } }),
  findMany: (ids) =>
    ids.length === 0 ? Promise.resolve([]) : getPrismaClient().account.findMany({ where: { id: { in: ids } } }),
  create: (data) => getPrismaClient().account.create({ data }),
  update: async (id, data, expectedVersion) => {
    const nextData = { ...data, version: { increment: 1 } }
    if (expectedVersion === undefined) {
      return getPrismaClient().account.update({ where: { id }, data: nextData })
    }
    const prisma = getPrismaClient()
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.account.updateMany({ where: { id, version: expectedVersion }, data: nextData })
      if (count === 0) return null
      return tx.account.findUnique({ where: { id } })
    })
  },
  remove: async (id) => (await getPrismaClient().account.deleteMany({ where: { id } })).count > 0
}

// ---------------------------------------------------------------- views

export const toAccountView = (account: AccountRecord, nowMs: number) => {
  const quota = AccountQuotaSchema.safeParse(account.quotaJson)
  // A cooldown in the past means the same as none.
  const cooling = account.cooldownUntil !== null && account.cooldownUntil.getTime() > nowMs
  return {
    id: account.id,
    name: account.name,
    kind: account.kind,
    vendor: account.vendor,
    enabled: account.enabled,
    priority: account.priority,
    baseUrl: account.baseUrl,
    // Derived read-only on the server (matches src/gateway/harnesses/runner.ts).
    configDir: account.kind === 'cli_harness' ? `${account.vendor}/${account.id}` : null,
    hasSecret: account.secretEnc !== null,
    authStatus: account.authStatus,
    authError: account.authError,
    authCheckedAt: isoOrNull(account.authCheckedAt),
    cooldownUntil: cooling ? isoOrNull(account.cooldownUntil) : null,
    cooldownReason: cooling ? account.cooldownReason : null,
    consecutiveFailures: account.consecutiveFailures,
    quotaJson: quota.success ? quota.data : null,
    quotaUpdatedAt: isoOrNull(account.quotaUpdatedAt),
    version: account.version,
    updatedAt: account.updatedAt.toISOString()
  }
}

const serializeInstructions = (instructions: LoginInstructions) => ({
  url: instructions.url,
  userCode: instructions.userCode === undefined ? null : instructions.userCode,
  needsCode: instructions.needsCode
})

const outcomeOfSnapshot = (snapshot: LoginSessionSnapshot): LoginOutcome | null => {
  if (snapshot.status === 'succeeded') return { status: 'signed-in' }
  if (snapshot.status === 'cancelled') return { status: 'cancelled' }
  if (snapshot.status === 'failed') {
    return { status: 'failed', reason: snapshot.error === undefined ? 'The sign-in was not completed' : snapshot.error }
  }
  return null
}

const assertValidJson = (content: string): void => {
  try {
    JSON.parse(content)
  } catch (cause) {
    throw new GatewayError('invalid_request', 'Credential file content must be valid JSON.', { cause })
  }
}

// ------------------------------------------------------------ validation

type AccountPatch = z.output<typeof AccountPatchSchema>

const assertPatchFits = (account: AccountRecord, patch: AccountPatch): void => {
  if (account.kind === 'cli_harness' && (patch.secret !== undefined || patch.baseUrl !== undefined)) {
    throw new GatewayError('invalid_request', 'A CLI harness account has no secret or base URL to change.')
  }
  if (account.vendor === 'openai_compat' && patch.baseUrl === null) {
    throw new GatewayError('invalid_request', 'baseUrl: an OpenAI-compatible account needs a base URL')
  }
  if (patch.baseUrl !== undefined && patch.baseUrl !== null && isApiKeyVendor(account.vendor)) {
    validateBaseUrl(patch.baseUrl, account.vendor)
  }
  if (
    patch.baseUrl !== undefined &&
    account.secretEnc !== null &&
    patch.secret === undefined &&
    originOf(patch.baseUrl) !== originOf(account.baseUrl)
  ) {
    throw new GatewayError(
      'invalid_request',
      'baseUrl: changing the host or scheme requires providing a new secret in the same request'
    )
  }
}

const saveCliCredentials = async (
  harnesses: AdminHarnessService,
  account: AccountRecord,
  input: z.output<typeof CredentialsInputSchema>
): Promise<void> => {
  if (input.token !== undefined) {
    if (account.vendor !== 'claude_cli') {
      throw new GatewayError('invalid_request', 'Setup tokens are only supported for Claude CLI accounts.')
    }
    await harnesses.saveClaudeToken(account.id, input.token)
    return
  }
  if (input.content === undefined) return
  if (account.vendor !== 'claude_cli' && account.vendor !== 'codex_cli') {
    throw new GatewayError(
      'invalid_request',
      'Credential file upload is only supported for Claude CLI and Codex CLI accounts.'
    )
  }
  const expectedFile = CREDENTIAL_FILE_NAMES[account.vendor]
  const filename = input.filename === undefined ? expectedFile : input.filename
  if (filename !== expectedFile) {
    throw new GatewayError('invalid_request', `filename: expected ${expectedFile} for ${account.vendor}`)
  }
  assertValidJson(input.content)
  await harnesses.saveCredentialFile(account.vendor, account.id, filename, input.content)
}

const assertCliAccount = (account: AccountRecord, action: string): void => {
  if (account.kind !== 'cli_harness' || !isCliVendor(account.vendor)) {
    throw new GatewayError('invalid_request', `Only CLI harness accounts can ${action}.`)
  }
}

const buildAccountPatch = (
  existing: AccountRecord,
  patch: AccountPatch,
  encrypt: (plaintext: string) => string,
  nowMs: number
): { changes: AccountChanges; credentialChanged: boolean; guardVersion: number | undefined } => {
  const { secret, expectedVersion, ...fields } = patch
  const credentialChanged =
    secret !== undefined || (fields.baseUrl !== undefined && fields.baseUrl !== existing.baseUrl)
  const guardVersion =
    expectedVersion !== undefined
      ? expectedVersion
      : secret !== undefined || fields.baseUrl !== undefined
        ? existing.version
        : undefined
  const changes: AccountChanges = {
    ...fields,
    ...(secret === undefined ? {} : { secretEnc: encrypt(secret) }),
    // What the upstream said about the old credential says nothing about the
    // new one. The newer authCheckedAt also lifts the pool's in-memory mark.
    ...(credentialChanged ? { authStatus: 'unknown', authError: null, authCheckedAt: dayjs(nowMs).toDate() } : {})
  }
  return { changes, credentialChanged, guardVersion }
}

// ---------------------------------------------------------------- routes

export interface AccountRouteDeps {
  store: AdminAccountStore
  pool: AdminAccountPool
  harnesses?: AdminHarnessService
  encrypt?: (plaintext: string) => string
  now: () => number
}

export const createAccountRoutes = ({
  store,
  pool,
  harnesses = defaultAdminHarnessService,
  encrypt = encryptSecret,
  now
}: AccountRouteDeps): Hono => {
  const app = new Hono()
  const view = (account: AccountRecord) => toAccountView(account, now())

  app.get('/harnesses', async (c) => c.json({ harnesses: await harnesses.getHarnessVersions() }))

  app.get('/', async (c) => c.json({ accounts: (await store.list()).map(view) }))

  app.post('/', async (c) => {
    const input = await parseBody(c, AccountCreateSchema)
    if (input.kind === 'api_key' && input.baseUrl !== null) {
      validateBaseUrl(input.baseUrl, input.vendor)
    }
    const { name, kind, vendor, enabled, priority } = input
    const credential =
      input.kind === 'api_key'
        ? { baseUrl: input.baseUrl, secretEnc: encrypt(input.apiKey), configDir: null }
        : { baseUrl: null, secretEnc: null, configDir: null }
    try {
      const record = await store.create({ name, kind, vendor, enabled, priority, ...credential })
      return c.json({ account: view(record) }, 201)
    } catch (error) {
      if (isUniqueViolation(error)) throw new GatewayError('conflict', 'That account name is already in use.')
      throw error
    }
  })

  app.patch('/:id', async (c) => {
    const patch = await parseBody(c, AccountPatchSchema)
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'account')
    assertPatchFits(existing, patch)
    const { changes, credentialChanged, guardVersion } = buildAccountPatch(existing, patch, encrypt, now())
    try {
      const updated = await store.update(id, changes, guardVersion)
      if (updated === null) {
        throw new GatewayError('conflict', 'Account was modified concurrently; reload and retry.')
      }
      if (!credentialChanged) return c.json({ account: view(updated) })
      await pool.clearAccountCooldown(id)
      return c.json({ account: view(found(await store.find(id), 'account')) })
    } catch (error) {
      if (isUniqueViolation(error)) throw new GatewayError('conflict', 'That account name is already in use.')
      throw error
    }
  })

  app.post('/:id/clear-cooldown', async (c) => {
    const id = c.req.param('id')
    found(await store.find(id), 'account')
    await pool.clearAccountCooldown(id)
    return c.json({ account: view(found(await store.find(id), 'account')) })
  })

  app.post('/:id/probe', async (c) => {
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'account')
    assertCliAccount(existing, 'be probed')
    const probe = await harnesses.probeAccountQuota(existing)
    return c.json({ account: view(found(await store.find(id), 'account')), probe })
  })

  app.post('/:id/login/start', async (c) => {
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'account')
    assertCliAccount(existing, 'start a CLI sign-in')
    if (!isHeadlessLoginVendor(existing.vendor)) {
      throw new GatewayError(
        'invalid_request',
        'Claude CLI uses a setup token or credentials file instead of headless login.'
      )
    }
    const session = await harnesses.startHeadlessLogin(existing.vendor, id)
    return c.json({ active: true, instructions: serializeInstructions(session.instructions) })
  })

  app.get('/:id/login/status', async (c) => {
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'account')
    const snapshot = harnesses.getLoginSession(id)
    if (snapshot === null) {
      return c.json({ active: false, instructions: null, outcome: null, account: view(existing) })
    }
    const active = snapshot.status === 'pending'
    return c.json({
      active,
      instructions: active && snapshot.instructions !== undefined ? serializeInstructions(snapshot.instructions) : null,
      outcome: outcomeOfSnapshot(snapshot),
      account: view(existing)
    })
  })

  app.post('/:id/login/code', async (c) => {
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'account')
    assertCliAccount(existing, 'submit a login code')
    const { code } = await parseBody(c, LoginCodeSchema)
    const outcome = await harnesses.submitLoginCode(id, code)
    if (outcome.status === 'signed-in') await pool.clearAccountCooldown(id)
    return c.json({ outcome, account: view(found(await store.find(id), 'account')) })
  })

  app.post('/:id/login/cancel', async (c) => {
    const id = c.req.param('id')
    found(await store.find(id), 'account')
    const cancelled = harnesses.cancelLoginSession(id)
    return c.json({ cancelled })
  })

  app.post('/:id/credentials', async (c) => {
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'account')
    assertCliAccount(existing, 'store CLI credentials')
    const input = await parseBody(c, CredentialsInputSchema)
    await saveCliCredentials(harnesses, existing, input)
    await store.update(id, { authStatus: 'unknown', authError: null, authCheckedAt: dayjs(now()).toDate() })
    await pool.clearAccountCooldown(id)
    return c.json({ account: view(found(await store.find(id), 'account')) })
  })

  app.delete('/:id', async (c) => {
    const id = c.req.param('id')
    const existing = found(await store.find(id), 'account')
    if (!(await store.remove(id))) throw new GatewayError('not_found', 'No such account.')
    pool.evictAccount(id)
    if (existing.kind === 'cli_harness' && isCliVendor(existing.vendor)) {
      harnesses.cancelLoginSession(id)
      try {
        await harnesses.removeAccountDirectory(existing.vendor, id)
      } catch (err) {
        logger.warn({ err, accountId: id, vendor: existing.vendor }, 'could not remove deleted CLI account directory')
      }
    }
    return c.json({ deleted: true })
  })

  return app
}
