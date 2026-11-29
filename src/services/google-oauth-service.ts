/**
 * Google OAuth (PKCE, installed-app client) for the Web UI — the credential
 * path behind Google AI Pro / Ultra on the Code Assist backend.
 *
 * Mirrors what the gemini CLI does on its first run: builds the consent URL
 * pointing at the operator's browser, then exchanges the code for tokens.
 * Persistence is subscription-connect-service's job — the tokens are proven
 * against Google, then land encrypted in the DB.
 *
 * Differences from the Claude / Codex flows, all forced by Google:
 *   - the client is a CONFIDENTIAL installed-app client, so `client_secret`
 *     rides in every token request (it is public by design; the gemini CLI
 *     ships it in its own source);
 *   - the authorize request asks for `access_type=offline` and
 *     `prompt=consent`, without which no refresh token is issued and the
 *     account would die with its first access token;
 *   - the token endpoint speaks form-urlencoded, not JSON.
 */

import { logger } from '../logger'
import {
  type GoogleTokenResponse,
  GoogleTokenResponseSchema,
  type GoogleUserInfo,
  GoogleUserInfoSchema
} from '../schemas/wire/oauth'

const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo'

// The gemini CLI's own installed-app client (Apache-2.0 source). A public
// identifier, not a secret — but the token endpoint still requires it.
export const GOOGLE_CLIENT_ID = '681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com'
export const GOOGLE_CLIENT_SECRET = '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'

// cloud-platform is what the Code Assist backend accepts; the userinfo pair
// labels the account. Deliberately narrower than the gemini CLI's set.
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile'
]

export const buildGoogleAuthorizeUrl = (opts: {
  redirectUri: string
  state: string
  codeChallenge: string
}): string => {
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    response_type: 'code',
    redirect_uri: opts.redirectUri,
    scope: GOOGLE_SCOPES.join(' '),
    code_challenge: opts.codeChallenge,
    code_challenge_method: 'S256',
    state: opts.state,
    access_type: 'offline',
    prompt: 'consent'
  })
  return `${GOOGLE_AUTHORIZE_URL}?${params}`
}

const tokenRequest = async (form: Record<string, string>): Promise<GoogleTokenResponse> => {
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, ...form })
  })
  const raw: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    logger.warn({ status: res.status }, '[google-oauth] token endpoint refused')
    throw new Error(`google token request failed: ${res.status}`)
  }
  const parsed = GoogleTokenResponseSchema.safeParse(raw)
  if (!parsed.success) throw new Error('google token response did not match expected shape')
  return parsed.data
}

/** Trade a refresh token for a new access token. Google does not rotate it. */
export const refreshGoogleToken = (refreshToken: string): Promise<GoogleTokenResponse> =>
  tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })

export const exchangeGoogleCode = (opts: {
  code: string
  codeVerifier: string
  redirectUri: string
}): Promise<GoogleTokenResponse> =>
  tokenRequest({
    grant_type: 'authorization_code',
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri
  })

/** The account the access token belongs to. Throws when Google refuses it. */
export const fetchGoogleUserInfo = async (accessToken: string): Promise<GoogleUserInfo> => {
  const res = await fetch(GOOGLE_USERINFO_URL, { headers: { authorization: `Bearer ${accessToken}` } })
  if (!res.ok) throw new Error(`google userinfo failed: ${res.status}`)
  const parsed = GoogleUserInfoSchema.safeParse(await res.json().catch(() => null))
  if (!parsed.success) throw new Error('google userinfo did not match expected shape')
  return parsed.data
}
