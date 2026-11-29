/**
 * Connecting a Google account (DB).
 *
 * The project is the whole point of this path. `:loadCodeAssist` both
 * proves the credentials and answers with the account's Cloud project, and
 * an account stored without one connects happily and then has nowhere to
 * send a request. So the cases here are about that resolution:
 *
 *   - a managed plan's project is taken from the backend and stored;
 *   - a Standard / Enterprise seat, which the backend never provisions for,
 *     needs the operator's project and is refused without one;
 *   - a typed project does not skip the proof — a tierless answer still
 *     refuses it.
 */

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { PrismaClient } from '../../src/generated/prisma/client'
import { connectGeminiAccount, type GeminiConnectTokens } from '../../src/services/subscription-connect-service'
import { HAS_DB, resetDbTables, teardownPrisma } from '../db/helpers'

// ─── Stubs ────────────────────────────────────────────────────────────
// Google's three calls, stubbed at the module boundary: the connect path
// only ever talks to them, so nothing here reaches the network.

const codeAssist = { tier: 'ai-ultra', project: 'gcp-managed', projectStatus: 200 }
const userInfo = { sub: 'google-sub-1', email: 'me@example.com', name: 'Me', status: 200 }

mock.module('../../src/services/code-assist/client', () => {
  class CodeAssistError extends Error {
    readonly status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  }
  const post = async (): Promise<Response> =>
    codeAssist.projectStatus === 200
      ? new Response(JSON.stringify({ cloudaicompanionProject: codeAssist.project }), { status: 200 })
      : new Response('{}', { status: codeAssist.projectStatus })
  return {
    CodeAssistError,
    CODE_ASSIST_BASE_URL: 'https://cloudcode-pa.googleapis.com/v1internal',
    CODE_ASSIST_USER_AGENT: 'CloudAssistTest',
    loadCodeAssistProject: async (): Promise<string | null> => {
      const res = await post()
      if (!res.ok) throw new CodeAssistError(res.status, `loadCodeAssist answered ${res.status}`)
      return codeAssist.project
    },
    loadCodeAssistTier: async (_token: string, entered: string | null) =>
      codeAssist.tier === null
        ? { plan: null, project: null }
        : { plan: codeAssist.tier, project: codeAssist.project ?? entered },
    retrieveUserQuota: async () => []
  }
})

mock.module('../../src/services/google-oauth-service', () => ({
  fetchGoogleUserInfo: async () => {
    if (userInfo.status !== 200) throw new Error(`google userinfo failed: ${userInfo.status}`)
    return { sub: userInfo.sub, email: userInfo.email, name: userInfo.name }
  },
  refreshGoogleToken: async () => ({ access_token: 'at-refreshed', expires_in: 3600 })
}))

// Storing an account encrypts its tokens, so a key has to exist. Any
// fixed value will do — nothing here decrypts across runs.
process.env.RIALTO_ACCOUNT_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef'

const { getPrismaClient } = await import('../../src/db/client')

afterAll(() => {
  mock.restore()
})

const tokens = (): GeminiConnectTokens => ({
  accessToken: 'at-live',
  refreshToken: 'rt-1',
  idToken: null,
  scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  expiresAt: Date.now() + 3_600_000
})

let prisma: PrismaClient

beforeEach(async () => {
  codeAssist.tier = 'ai-ultra'
  codeAssist.project = 'gcp-managed'
  codeAssist.projectStatus = 200
  userInfo.status = 200
  if (!HAS_DB) return
  await resetDbTables()
  prisma = getPrismaClient()
  await prisma.provider.create({
    data: {
      name: 'gemini-cli',
      apiBaseUrl: 'https://cloudcode-pa.googleapis.com/v1internal',
      authMode: 'subscription',
      apiStyle: 'gemini_code_assist',
      enabled: false
    }
  })
})

afterAll(async () => {
  await teardownPrisma()
})

describe.skipIf(!HAS_DB)('connectGeminiAccount', () => {
  test('a managed plan stores the project and plan the backend answered with', async () => {
    await connectGeminiAccount(tokens(), null, prisma)

    const account = await prisma.subAccount.findFirstOrThrow()
    expect(account.codeAssistProjectId).toBe('gcp-managed')
    expect(account.plan).toBe('ai-ultra')
    expect(account.userId).toBe('google-sub-1')
    expect(account.authStatus).toBe('live')
  })

  test('a Standard / Enterprise seat is refused without a project', async () => {
    codeAssist.project = null
    // Onboarded enough to have a tier, but the backend names no project.
    codeAssist.tier = 'standard'

    const failure = await connectGeminiAccount(tokens(), null, prisma).catch((err: unknown) => err)

    expect((failure as { status: number }).status).toBe(400)
    expect((failure as Error).message).toContain('project')
    expect(await prisma.subAccount.count()).toBe(0)
  })

  test('the typed project is kept when the backend names none', async () => {
    codeAssist.project = null

    await connectGeminiAccount(tokens(), 'operator-project', prisma)

    const account = await prisma.subAccount.findFirstOrThrow()
    expect(account.codeAssistProjectId).toBe('operator-project')
  })

  test('a tierless account refuses a typed project too', async () => {
    // Typing a project must not skip the proof: an account Google does
    // not know would connect and then fail on its first request.
    codeAssist.project = null
    codeAssist.tier = null

    const failure = await connectGeminiAccount(tokens(), 'operator-project', prisma).catch((err: unknown) => err)
    expect((failure as { status: number }).status).toBe(400)
  })

  test('a refused token is reported as Google refusing the credentials', async () => {
    codeAssist.projectStatus = 401

    const failure = await connectGeminiAccount(tokens(), null, prisma).catch((err: unknown) => err)
    // 400 like every other vendor's refusal: it is the operator's input
    // that is wrong, and the message names the status Google gave.
    expect((failure as { status: number }).status).toBe(400)
    expect((failure as Error).message).toContain('Google rejected')
    expect((failure as Error).message).toContain('401')
  })
})
