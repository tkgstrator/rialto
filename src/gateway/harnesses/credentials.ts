/** Storing a CLI account's credential, however it was obtained. */
import { randomUUID } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { encryptSecret } from '@/core/crypto'
import { GatewayError } from '@/core/ir'
import { getPrismaClient } from '@/db/client'
import dayjs from '@/lib/dayjs'
import { ensureAccountDir } from './runner'
import { type HarnessVendor, harnessVendorOf } from './types'

export interface CredentialUpdate {
  authStatus: 'live' | 'unknown'
  /** Set for a Claude token, or cleared to null when switching to file credentials. */
  secretEnc?: string | null
}

export interface CredentialStore {
  save: (accountId: string, update: CredentialUpdate) => Promise<void>
}

export const prismaCredentialStore: CredentialStore = {
  save: async (accountId, update) => {
    // authCheckedAt is what tells the account pool to forget that the
    // previous credential was refused.
    const data = { ...update, authError: null, authCheckedAt: dayjs().toDate() }
    const { count } = await getPrismaClient().account.updateMany({ where: { id: accountId }, data })
    if (count === 0) throw new GatewayError('not_found', 'No such account')
  }
}

const ClaudeTokenSchema = z.string().regex(/^sk-ant-oat\d+-[\w-]+$/)

/** The output of `claude setup-token`. */
export const saveClaudeToken = async (
  accountId: string,
  token: string,
  store: CredentialStore = prismaCredentialStore
): Promise<void> => {
  const parsed = ClaudeTokenSchema.safeParse(token.trim())
  if (!parsed.success) {
    throw new GatewayError('invalid_request', 'That is not a Claude Code token. Create one with `claude setup-token`.')
  }
  await store.save(accountId, { authStatus: 'unknown', secretEnc: encryptSecret(parsed.data) })
}

interface CredentialFileSpec {
  name: string
  schema: z.ZodType<Record<string, unknown>>
}

const CREDENTIAL_FILES: Record<HarnessVendor, CredentialFileSpec | null> = {
  claude_cli: {
    name: '.credentials.json',
    schema: z.looseObject({ claudeAiOauth: z.looseObject({ accessToken: z.string().nonempty() }) })
  },
  codex_cli: {
    name: 'auth.json',
    schema: z.union([
      z.looseObject({ tokens: z.looseObject({ access_token: z.string().nonempty() }) }),
      z.looseObject({ OPENAI_API_KEY: z.string().nonempty() })
    ])
  },
  agy_cli: null
}

const parseJsonContent = (content: string): unknown => {
  try {
    return JSON.parse(content)
  } catch {
    return undefined
  }
}

const readCredentialFile = (validVendor: HarnessVendor, filename: string, content: string) => {
  const spec = CREDENTIAL_FILES[validVendor]
  if (spec === null) {
    throw new GatewayError('invalid_request', `${validVendor} accounts sign in with headless login, not a file upload`)
  }
  if (filename.trim() !== spec.name) {
    throw new GatewayError('invalid_request', `Expected credential file ${spec.name} for ${validVendor}`)
  }
  const parsed = spec.schema.safeParse(parseJsonContent(content))
  if (!parsed.success) throw new GatewayError('invalid_request', `That is not the content of a ${spec.name} file`)
  return { name: spec.name, data: parsed.data }
}

/** Refuses what `saveCredentialFile` would refuse, without touching anything. */
export const assertCredentialFile = (vendor: HarnessVendor, filename: string, content: string): void => {
  readCredentialFile(harnessVendorOf(vendor), filename, content)
}

/** A `.credentials.json` or `auth.json` copied from a signed-in machine. */
export const saveCredentialFile = async (
  vendor: HarnessVendor,
  accountId: string,
  filename: string,
  content: string,
  store: CredentialStore = prismaCredentialStore
): Promise<void> => {
  const validVendor = harnessVendorOf(vendor)
  const { name, data } = readCredentialFile(validVendor, filename, content)
  const target = path.join(await ensureAccountDir(validVendor, accountId), name)
  // Renamed into place: a CLI may be reading the old file right now.
  const draft = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(draft, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' })
    await rename(draft, target)
  } finally {
    await rm(draft, { force: true })
  }
  await store.save(
    accountId,
    validVendor === 'claude_cli' ? { authStatus: 'unknown', secretEnc: null } : { authStatus: 'unknown' }
  )
}
