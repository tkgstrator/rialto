/**
 * `cloudcode-pa.googleapis.com/v1internal:*` — the Code Assist backend
 * behind Google AI Pro / Ultra (through the gemini CLI's OAuth client) and
 * behind Gemini Code Assist Standard / Enterprise.
 *
 * Three calls, and each exists for a different stage:
 *
 *   - `loadCodeAssistProject` runs when an account is CONNECTED. A managed
 *     plan (free / AI Pro / AI Ultra) answers with a project id Google
 *     provisions; a Standard / Enterprise seat answers with the operator's
 *     own project, which therefore has to be supplied up front.
 *   - `retrieveUserQuota` runs on every usage poll. It needs that project
 *     id and answers per-model buckets of what is left.
 *   - `generateContent` / `streamGenerateContent` run per request.
 *
 * None of it is documented. Every read is defensive, and a body that does
 * not match is "no reading", never a thrown shape error in the hot path.
 */

import { logger } from '../../logger'
import {
  type LoadCodeAssistResponse,
  LoadCodeAssistResponseSchema,
  type QuotaBucket,
  type RetrieveUserQuotaResponse,
  RetrieveUserQuotaResponseSchema
} from '../../schemas/wire/oauth'

export const CODE_ASSIST_BASE_URL = 'https://cloudcode-pa.googleapis.com/v1internal'

// The gemini CLI identifies itself; the backend logs it and Standard /
// Enterprise routing has been seen to key off it.
export const CODE_ASSIST_USER_AGENT = 'CloudCodePlugin/1.0 (giallo)'

export class CodeAssistError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'CodeAssistError'
    this.status = status
  }
}

const headersFor = (accessToken: string): Record<string, string> => ({
  authorization: `Bearer ${accessToken}`,
  'content-type': 'application/json',
  'user-agent': CODE_ASSIST_USER_AGENT
})

const post = (accessToken: string, method: string, body: unknown): Promise<Response> =>
  fetch(`${CODE_ASSIST_BASE_URL}:${method}`, {
    method: 'POST',
    headers: headersFor(accessToken),
    body: JSON.stringify(body)
  })

/**
 * The project an account is onboarded to, or null when the backend knows
 * of none (a Standard / Enterprise account whose project was not supplied
 * yet — the operator has to name it).
 *
 * A 401 / 403 here is the credentials' verdict; the connect path turns it
 * into "Google rejected these credentials".
 */
export const loadCodeAssistProject = async (accessToken: string): Promise<string | null> => {
  const parsed = LoadCodeAssistResponseSchema.safeParse(await loadCodeAssist(accessToken))
  if (!parsed.success) return null
  return projectOf(parsed.data)
}

const loadCodeAssist = async (accessToken: string): Promise<unknown> => {
  const res = await post(accessToken, 'loadCodeAssist', {
    metadata: { pluginType: 'GEMINI_CLI', pluginVersion: '0.57.0' }
  })
  if (!res.ok) throw new CodeAssistError(res.status, `loadCodeAssist answered ${res.status}`)
  return res.json().catch(() => null)
}

// `cloudaicompanionProject` is a plain string for managed accounts and an
// `{ id }` object for user-defined ones.
const projectOf = (body: LoadCodeAssistResponse): string | null => {
  const raw = body.cloudaicompanionProject
  if (typeof raw === 'string' && raw.length > 0) return raw
  if (raw !== null && typeof raw === 'object' && 'id' in raw) {
    const id = Reflect.get(raw, 'id')
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  return null
}

/**
 * Per-model remaining quota. Empty on any failure: a quota read is a nice
 * to have, and an account with no reading is still usable (the router
 * treats it as unknown rather than spent).
 */
export const retrieveUserQuota = async (accessToken: string, project: string): Promise<QuotaBucket[]> => {
  try {
    const res = await post(accessToken, 'retrieveUserQuota', { project })
    if (!res.ok) {
      logger.warn({ status: res.status }, '[code-assist] retrieveUserQuota non-OK')
      return []
    }
    const parsed = RetrieveUserQuotaResponseSchema.safeParse(await res.json().catch(() => null))
    if (!parsed.success) return []
    return (parsed.data as RetrieveUserQuotaResponse).buckets
  } catch (err) {
    logger.warn({ err }, '[code-assist] retrieveUserQuota threw')
    return []
  }
}

/**
 * The tier the account is onboarded to (`free` / `ai-pro` / `ai-ultra`), for
 * the plan label and the monthly price, together with the project the
 * backend answers for it.
 *
 * Both come from the same `:loadCodeAssist` call, so a Standard / Enterprise
 * seat whose project the operator had to type still proves itself here
 * instead of being stored on a guess. A tierless answer means Google does
 * not know the account: the caller's project is refused.
 */
export const loadCodeAssistTier = async (
  accessToken: string,
  enteredProject: string | null
): Promise<{ plan: string | null; project: string | null }> => {
  try {
    const parsed = LoadCodeAssistResponseSchema.safeParse(await loadCodeAssist(accessToken))
    if (!parsed.success) return { plan: null, project: null }
    const plan = tierOf(parsed.data)
    return { plan, project: plan === null ? null : (projectOf(parsed.data) ?? enteredProject) }
  } catch {
    return { plan: null, project: null }
  }
}

const tierOf = (body: LoadCodeAssistResponse): string | null => {
  const tier = body.currentTier
  if (typeof tier === 'string' && tier.length > 0) return tier
  if (tier !== null && typeof tier === 'object' && 'id' in tier) {
    const id = Reflect.get(tier, 'id')
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  return null
}
