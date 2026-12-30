/**
 * Whether a vendor still takes an account's API key. Asks for the list of
 * models, which every vendor has and none charges for.
 */
import { z } from 'zod'
import { classifyAccountError } from '@/core/account-errors'
import { GatewayError } from '@/core/ir'
import { type ApiKeyVendor, isApiKeyVendor } from '@/core/vendors'
import type { AccountProbe, AuthCheck } from '@/gateway/harnesses/quota'
import { redactMessage } from '@/gateway/sdk'
import { apiKeyOf, baseUrlOf } from '@/gateway/sdk/account'
import { fetchFor } from '@/gateway/sdk/upstream-fetch'
import dayjs from '@/lib/dayjs'
import type { AccountRecord, AdminAccountStore } from './accounts'

const TIMEOUT_MS = 15_000
/** Enough for any vendor's error; the rest is not read. */
const MAX_ERROR_CHARS = 16_384

interface VendorCheck {
  /** Left out where the operator has to name one. */
  baseUrl?: string
  path: string
  headers: (apiKey: string) => Record<string, string>
}

const bearer = (apiKey: string): Record<string, string> => ({ authorization: `Bearer ${apiKey}` })

// The same base URLs the SDKs are given, version included.
const CHECKS: Record<ApiKeyVendor, VendorCheck> = {
  anthropic: {
    baseUrl: 'https://api.anthropic.com/v1',
    path: '/models?limit=1',
    headers: (apiKey) => ({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' })
  },
  openai: { baseUrl: 'https://api.openai.com/v1', path: '/models', headers: bearer },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    path: '/models?pageSize=1',
    headers: (apiKey) => ({ 'x-goog-api-key': apiKey })
  },
  openai_compat: { path: '/models', headers: bearer }
}

const readStart = async (response: Response): Promise<string> => {
  if (response.body === null) return ''
  const decoder = new TextDecoder()
  const state = { text: '' }
  // Leaving the loop cancels the rest of the body.
  for await (const chunk of response.body) {
    state.text += decoder.decode(chunk, { stream: true })
    if (state.text.length >= MAX_ERROR_CHARS) break
  }
  return state.text.slice(0, MAX_ERROR_CHARS)
}

const ErrorBodySchema = z.object({ error: z.object({ message: z.string().nonempty() }) })

const messageIn = (text: string): string => {
  try {
    const parsed = ErrorBodySchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data.error.message : text
  } catch {
    return text
  }
}

const judgeAnswer = async (response: Response, apiKey: string): Promise<AuthCheck> => {
  const { status } = response
  if (response.ok) {
    await response.body?.cancel()
    return { state: 'live' }
  }
  const text = await readStart(response)
  // By value first: a server of the operator's own may quote any kind of key.
  const words = redactMessage(messageIn(apiKey.length === 0 ? text : text.replaceAll(apiKey, '[key]'))).trim()
  const reason = words.length === 0 ? `HTTP ${status}` : `HTTP ${status}: ${words}`
  // Google answers a wrong key with a 400, which only its text explains.
  const isRefused = status === 401 || status === 403 || classifyAccountError({ status, body: text }).kind === 'auth'
  return { state: isRefused ? 'invalid' : 'unknown', reason }
}

/** Our own refusals keep the reason in the cause, away from gateway clients. Here it is the operator who asks. */
const reasonOf = (error: unknown): string => {
  const shown = error instanceof GatewayError && error.cause instanceof Error ? error.cause : error
  if (!(shown instanceof Error)) return 'The upstream could not be reached.'
  return shown.name === 'TimeoutError' ? 'The upstream did not answer in time.' : redactMessage(shown.message)
}

const checkKey = async (account: AccountRecord, vendor: ApiKeyVendor): Promise<AuthCheck> => {
  const { baseUrl, path, headers } = CHECKS[vendor]
  try {
    // Only a local server can do without a key.
    const apiKey = vendor === 'openai_compat' && account.secretEnc === null ? '' : apiKeyOf(account)
    const response = await fetchFor(account)(`${baseUrlOf(account, baseUrl).replace(/\/+$/, '')}${path}`, {
      headers: { accept: 'application/json', ...(apiKey.length > 0 && headers(apiKey)) },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    return await judgeAnswer(response, apiKey)
  } catch (error) {
    return { state: 'unknown', reason: reasonOf(error) }
  }
}

/**
 * A check that failed says nothing about the key, so `unknown` lets requests
 * go on trying it. It does not replace `invalid`: that would send them back
 * to a key the vendor has refused because its network was down for a moment.
 */
const authChanges = (account: AccountRecord, auth: AuthCheck, checkedAt: Date) => {
  if (auth.state === 'live') return { authStatus: 'live', authError: null, authCheckedAt: checkedAt } as const
  if (auth.state === 'invalid') {
    return { authStatus: 'invalid', authError: auth.reason, authCheckedAt: checkedAt } as const
  }
  if (auth.state === 'present' || account.authStatus === 'invalid') return null
  return { authStatus: 'unknown', authError: auth.reason, authCheckedAt: checkedAt } as const
}

interface ProbeDeps {
  store: Pick<AdminAccountStore, 'update'>
  now: () => number
}

/** The same answer as for a CLI account, so the UI reads both alike. */
export const probeApiKeyAccount = async (account: AccountRecord, { store, now }: ProbeDeps): Promise<AccountProbe> => {
  if (!isApiKeyVendor(account.vendor)) {
    throw new GatewayError('internal_error', `${account.vendor} is not an API key vendor`)
  }
  const auth = await checkKey(account, account.vendor)
  const changes = authChanges(account, auth, dayjs(now()).toDate())
  // The version is what was read before the check: the verdict on a key that
  // has been replaced since must not be stored against the new one.
  if (changes !== null && (await store.update(account.id, changes, account.version)) === null) {
    throw new GatewayError('conflict', 'The account was changed while it was being checked; try again.')
  }
  return { auth, quota: null }
}
