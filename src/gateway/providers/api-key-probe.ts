/**
 * Whether a vendor still takes an account's API key. Asks for the list of
 * models, which every vendor has and none charges for.
 */
import { z } from 'zod'
import { classifyAccountError } from '@/core/account-errors'
import { GatewayError } from '@/core/ir'
import { apiKeyOf, baseUrlOf } from '../sdk/account'
import { redactMessage } from '../sdk/errors'
import { fetchFor } from '../sdk/upstream-fetch'
import type { AccountProbe, AuthCheck, ProviderAccount } from './base'

const TIMEOUT_MS = 15_000
/** Enough for any vendor's error; the rest is not read. */
const MAX_ERROR_CHARS = 16_384

export interface ApiKeyProbeArgs {
  account: ProviderAccount
  /** Left out where the operator has to name one. */
  defaultBaseUrl: string | undefined
  path: string
  headers: (apiKey: string) => Record<string, string>
  allowsAnonymous: boolean
  signal?: AbortSignal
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

// How vendors and proxies say that the key itself is wrong.
const REFUSED_KEY = /api key not valid|api_key_invalid|invalid_api_key|(?:invalid|incorrect) (?:x-)?api[ -]key/i

/**
 * A 403 is usually about the list of models, not the key: one restricted to
 * chat may not ask for it, and still answers requests.
 */
const isKeyRefused = (status: number, body: string): boolean =>
  status === 403 ? REFUSED_KEY.test(body) : classifyAccountError({ status, body }).kind === 'auth'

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
  return { state: isKeyRefused(status, text) ? 'invalid' : 'unknown', reason }
}

/** Our own refusals keep the reason in the cause, away from gateway clients. Here it is the operator who asks. */
const reasonOf = (error: unknown): string => {
  const shown = error instanceof GatewayError && error.cause instanceof Error ? error.cause : error
  if (!(shown instanceof Error)) return 'The upstream could not be reached.'
  return shown.name === 'TimeoutError' ? 'The upstream did not answer in time.' : redactMessage(shown.message)
}

const checkKey = async (args: ApiKeyProbeArgs): Promise<AuthCheck> => {
  const { account, defaultBaseUrl, path, headers, allowsAnonymous, signal } = args
  try {
    const apiKey = allowsAnonymous && account.secretEnc === null ? '' : apiKeyOf(account)
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    const response = await fetchFor(account)(`${baseUrlOf(account, defaultBaseUrl).replace(/\/+$/, '')}${path}`, {
      headers: { accept: 'application/json', ...(apiKey.length > 0 && headers(apiKey)) },
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    })
    return await judgeAnswer(response, apiKey)
  } catch (error) {
    return { state: 'unknown', reason: reasonOf(error) }
  }
}

/** The same answer as for a CLI account, so the UI reads both alike. */
export const probeApiKeyEndpoint = async (args: ApiKeyProbeArgs): Promise<AccountProbe> => ({
  auth: await checkKey(args),
  quota: null
})
