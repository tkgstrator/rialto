/**
 * A token refresh shared by every reader of a Gemini account.
 *
 * Google's refresh token is stable — a grant does not rotate it — so
 * unlike Codex there is no rotation race to lose. What there is: the proxy,
 * the usage poller and the profile sync can all notice an expiring token at
 * the same moment, and each would spend its own refresh call. One in-flight
 * promise per account keeps that to one.
 *
 * Never throws. On failure the caller gets the token it already held and
 * the upstream 401 drives re-authentication, exactly like the OAuth base
 * class's own path.
 */

import dayjs from '../../lib/dayjs'
import { logger } from '../../logger'
import { refreshGoogleToken } from '../google-oauth-service'
import { updateSubAccountAccessToken } from '../subscription-account-sync/read'

const REFRESH_LEEWAY_MS = 5 * 60 * 1000

const inflight = new Map<string, Promise<string | null>>()

/**
 * A usable access token for the account. Refreshes first when the stored
 * expiry is at or near, writes the new grant back, and returns null only
 * when a refresh was needed and failed (callers then fall back to the
 * stored token themselves).
 */
export async function ensureFreshGeminiAccessToken(auth: {
  subAccountId: string
  accessToken: string
  refreshToken: string | null
  expiresAt: Date | null
}): Promise<string> {
  const needsRefresh = auth.expiresAt === null || auth.expiresAt.valueOf() - Date.now() <= REFRESH_LEEWAY_MS
  if (!needsRefresh || auth.refreshToken === null || auth.refreshToken.length === 0) return auth.accessToken

  const running = inflight.get(auth.subAccountId)
  if (running !== undefined) return (await running) ?? auth.accessToken

  const run = (async (): Promise<string | null> => {
    try {
      const grant = await refreshGoogleToken(auth.refreshToken ?? '')
      await updateSubAccountAccessToken(auth.subAccountId, {
        accessToken: grant.access_token,
        refreshToken: grant.refresh_token,
        expiresAt: grant.expires_in === undefined ? null : dayjs().add(grant.expires_in, 'second').toDate()
      })
      return grant.access_token
    } catch (err) {
      logger.warn({ subAccountId: auth.subAccountId, err }, '[gemini] token refresh failed')
      return null
    }
  })().finally(() => {
    inflight.delete(auth.subAccountId)
  })

  inflight.set(auth.subAccountId, run)
  return (await run) ?? auth.accessToken
}
