/**
 * OAuth schemas consumed by the OAuth transformers (claude-code-oauth,
 * codex-oauth) at request time: the upstream refresh response, the
 * Anthropic /api/oauth/profile envelope, and the runtime overlay block
 * the pipeline grafts onto `provider.transformer.subscriptionAuth`.
 *
 * These all cross a trust boundary (HTTP response, pipeline overlay).
 * Schemas are strict so safeParse failures surface as HTTPException at
 * the transformer layer.
 *
 * In wire/ despite being outbound: the vendors define these envelopes,
 * we only track them. That is the property this layer sorts on, not the
 * direction of travel.
 */

import { z } from '@hono/zod-openapi'

// ─── Anthropic OAuth refresh response ──────────────────────────────────

export const OauthRefreshResponseSchema = z.object({
  access_token: z.string().nonempty(),
  refresh_token: z.string().nonempty().optional(),
  expires_in: z.number().int().nonnegative().optional()
})
export type OauthRefreshResponse = z.infer<typeof OauthRefreshResponseSchema>

// ─── OpenAI (Codex) token endpoint responses ───────────────────────────
//
// POST https://auth.openai.com/oauth/token, form-urlencoded per
// RFC 6749. Both grants return the same envelope; the difference is that
// a refresh may omit `id_token` when nothing about the user's session
// changed, while an authorization_code exchange always carries one (it
// is where the account identity comes from).

export const CodexTokenExchangeResponseSchema = z.object({
  access_token: z.string().nonempty(),
  id_token: z.string().nonempty(),
  refresh_token: z.string().nonempty(),
  expires_in: z.number().int().nonnegative().optional()
})
export type CodexTokenExchangeResponse = z.infer<typeof CodexTokenExchangeResponseSchema>

export const CodexRefreshResponseSchema = z.object({
  access_token: z.string().nonempty(),
  refresh_token: z.string().nonempty(),
  id_token: z.string().nonempty().optional(),
  expires_in: z.number().int().nonnegative().optional()
})
export type CodexRefreshResponse = z.infer<typeof CodexRefreshResponseSchema>

// ─── Codex device-code authorization ───────────────────────────────────
//
// `codex login --device-auth`, captured from openai/codex
// codex-rs/login/src/device_code_auth.rs at commit
// d4fcb2873bf23464cfacd804a31d46529db943b0:
//
//   1. POST {issuer}/api/accounts/deviceauth/usercode  { client_id }
//        → UserCodeResp. The struct accepts `user_code` OR `usercode`,
//        and `interval` arrives as a numeric STRING (its own custom
//        deserializer parses it) — both handled in codex-auth/device-code.ts,
//        so this schema stays a literal description of the wire shape.
//        The verification URL is never part of this response: the CLI
//        builds it itself as `{issuer}/codex/device`.
//   2. Poll POST {issuer}/api/accounts/deviceauth/token
//        { device_auth_id, user_code } — 200 once the operator has entered
//        the code (CodeSuccessResp below); 403/404 means "still pending"
//        and is not a schema failure, so the caller branches on HTTP
//        status before ever parsing a body against this schema.
export const CodexDeviceUserCodeResponseSchema = z.object({
  device_auth_id: z.string().nonempty(),
  user_code: z.string().nonempty().optional(),
  usercode: z.string().nonempty().optional(),
  interval: z.union([z.string().nonempty(), z.number()]).optional()
})
export type CodexDeviceUserCodeResponse = z.infer<typeof CodexDeviceUserCodeResponseSchema>

// The device-auth server mints its own PKCE pair and hands the verifier
// back here once the code is redeemed — unlike the browser flow, this
// client never generates code_verifier itself.
export const CodexDeviceTokenResponseSchema = z.object({
  authorization_code: z.string().nonempty(),
  code_challenge: z.string().nonempty(),
  code_verifier: z.string().nonempty()
})
export type CodexDeviceTokenResponse = z.infer<typeof CodexDeviceTokenResponseSchema>

// ─── Anthropic OAuth profile response ──────────────────────────────────
//
// GET https://api.anthropic.com/api/oauth/profile (with the
// `anthropic-beta: oauth-2025-04-20` header). Used to enrich the
// SubAccount row with user-facing identity (uuid / email / display name)
// since the on-disk `.credentials.json` never carries those fields.
// Optional surfaces lean toward "anthropic could add or rename here";
// the discriminator fields we actually depend on (`account.uuid`,
// `account.email`) are required.
export const ClaudeOAuthProfileAccountSchema = z.object({
  uuid: z.string().nonempty(),
  full_name: z.string().nonempty().optional(),
  display_name: z.string().nonempty().optional(),
  email: z.string().nonempty(),
  has_claude_max: z.boolean().optional(),
  has_claude_pro: z.boolean().optional()
})

export const ClaudeOAuthProfileOrganizationSchema = z.object({
  uuid: z.string().nonempty(),
  name: z.string().nonempty().optional(),
  organization_type: z.string().nonempty().optional(),
  billing_type: z.string().nonempty().optional(),
  rate_limit_tier: z.string().nonempty().optional(),
  has_extra_usage_enabled: z.boolean().optional(),
  subscription_status: z.string().nonempty().optional()
})

export const ClaudeOAuthProfileSchema = z.object({
  account: ClaudeOAuthProfileAccountSchema,
  organization: ClaudeOAuthProfileOrganizationSchema.optional(),
  application: z
    .object({
      uuid: z.string().nonempty(),
      name: z.string().nonempty().optional(),
      slug: z.string().nonempty().optional()
    })
    .optional()
})
export type ClaudeOAuthProfile = z.infer<typeof ClaudeOAuthProfileSchema>

// ─── Runtime credential / overlay shapes used by the OAuth base class ──

/**
 * Resolved OAuth credentials handed to a transformer at request time.
 * `token` is always present; `accountId` is codex-specific (used in the
 * `chatgpt-account-id` request header).
 */
export const OauthCredentialsSchema = z.object({
  token: z.string().nonempty(),
  accountId: z.string().nonempty().optional()
})
export type OauthCredentials = z.infer<typeof OauthCredentialsSchema>

/**
 * The `subscriptionAuth` block the pipeline overlays onto
 * `provider.transformer` from the DB-synced credentials table. Every
 * field is `unknown` because the source rows can contain decryption
 * failures (nulls) the OAuth base narrows defensively before use.
 */
// Strict shape — every field is parsed and narrowed here so the OAuth
// base can just read off `.data` instead of re-checking each property.
// `accessToken` is required at the type level even though the wire
// always carries it; the base treats an empty parse failure as "no
// active subscription account" and refuses to proceed.
// `expiresAt` accepts ISO strings (overlay round-trip) and Dates
// (direct Prisma row) via z.coerce.date.
export const OauthSubscriptionAuthBlockSchema = z.object({
  subAccountId: z.string().nonempty(),
  accessToken: z.string().nonempty(),
  refreshToken: z.string().nonempty().nullable().optional(),
  idToken: z.string().nonempty().nullable().optional(),
  accountId: z.string().nonempty().nullable().optional(),
  expiresAt: z.coerce.date().nullable().optional()
})
export type OauthSubscriptionAuthBlock = z.infer<typeof OauthSubscriptionAuthBlockSchema>

/**
 * The fields the OAuth transformers read off `provider.transformer`
 * (alongside the resolved `use[]` chain).
 */
export const OauthProviderTransformerSchema = z.object({
  subscriptionCredentialPath: z.unknown().optional(),
  subscriptionAuth: OauthSubscriptionAuthBlockSchema.optional()
})
export type OauthProviderTransformer = z.infer<typeof OauthProviderTransformerSchema>

// ─── Credential file import schemas ────────────────────────────────────
//
// Accepted formats for POST /api/oauth/import-credentials.

const ClaudeTokensSchema = z.object({
  accessToken: z.string().nonempty(),
  refreshToken: z.string().default(''),
  expiresAt: z.number().nullable().optional(),
  scopes: z.array(z.string()).optional()
})

// ~/.claude/.credentials.json wraps tokens under a `claudeAiOauth` key;
// the flat variant is also accepted for convenience.
export const ClaudeCredentialsFileSchema = z.union([
  z.object({ claudeAiOauth: ClaudeTokensSchema }).transform((v) => v.claudeAiOauth),
  ClaudeTokensSchema
])
export type ClaudeCredentialsFile = z.infer<typeof ClaudeCredentialsFileSchema>

// ~/.codex/auth.json nests tokens under a `tokens` key using snake_case.
//
// The file carries `account_id` alongside the tokens, and that is the
// value we actually need — the id_token is only ever read to derive it
// (plus display fields). So accept either: a file with `account_id` is
// importable without an id_token, matching what chatmock reads. One of
// the two must be present or the account cannot be identified at all.
export const CodexCredentialsFileSchema = z
  .object({
    tokens: z.object({
      access_token: z.string().nonempty(),
      refresh_token: z.string().default(''),
      id_token: z.string().nonempty().nullable().optional(),
      account_id: z.string().nonempty().nullable().optional()
    })
  })
  .transform((v) => ({
    accessToken: v.tokens.access_token,
    refreshToken: v.tokens.refresh_token,
    idToken: typeof v.tokens.id_token === 'string' ? v.tokens.id_token : null,
    accountId: typeof v.tokens.account_id === 'string' ? v.tokens.account_id : null
  }))
  .refine((v) => v.idToken !== null || v.accountId !== null, {
    message: 'codex credentials must carry either tokens.id_token or tokens.account_id'
  })
export type CodexCredentialsFile = z.infer<typeof CodexCredentialsFileSchema>

// ─── PackageJson (codex CLI version probe) ─────────────────────────────

/** Minimal `package.json` shape codex-oauth reads to fingerprint the
 *  installed @openai/codex package version. */
export const PackageJsonSchema = z.object({
  version: z.string().nonempty()
})
export type PackageJson = z.infer<typeof PackageJsonSchema>

// ─── Google OAuth (Gemini Code Assist) ─────────────────────────────────
//
// Google's token endpoint is RFC 6749 form-urlencoded like Codex's, but
// the installed-app client is a confidential one: `client_secret` must
// ride in every token request, and a refresh grant omits `id_token` unless
// the grant asked for `openid`. Refresh tokens are not rotated, so an
// omitted `refresh_token` means "keep the stored one".
export const GoogleTokenResponseSchema = z.object({
  access_token: z.string().nonempty(),
  refresh_token: z.string().nonempty().optional(),
  id_token: z.string().nonempty().optional(),
  expires_in: z.number().int().nonnegative().optional()
})
export type GoogleTokenResponse = z.infer<typeof GoogleTokenResponseSchema>

// `https://openidconnect.googleapis.com/v1/userinfo`. `sub` is the stable
// account key; the rest only labels the row.
export const GoogleUserInfoSchema = z.object({
  sub: z.string().nonempty(),
  email: z.string().nonempty().optional(),
  name: z.string().nonempty().optional()
})
export type GoogleUserInfo = z.infer<typeof GoogleUserInfoSchema>

// ~/.gemini/oauth_creds.json — written by the gemini CLI (google-auth-library
// Credentials, verbatim). `expiry_date` is epoch **milliseconds**; reading
// it as seconds makes every token look expired.
export const GeminiCredentialsFileSchema = z
  .object({
    access_token: z.string().nonempty(),
    refresh_token: z.string().default(''),
    id_token: z.string().nonempty().nullable().optional(),
    scope: z.string().nullable().optional(),
    expiry_date: z.number().nullable().optional(),
    // Rialto's own addition: the CLI has no such field, but a Standard /
    // Enterprise seat cannot address the backend without one.
    project_id: z.string().nullable().optional()
  })
  .transform((v) => ({
    accessToken: v.access_token,
    refreshToken: v.refresh_token,
    idToken: typeof v.id_token === 'string' ? v.id_token : null,
    scopes: typeof v.scope === 'string' ? v.scope.split(/\s+/).filter(Boolean) : [],
    expiresAt: typeof v.expiry_date === 'number' ? v.expiry_date : null,
    projectId: typeof v.project_id === 'string' && v.project_id.length > 0 ? v.project_id : null
  }))
export type GeminiCredentialsFile = z.infer<typeof GeminiCredentialsFileSchema>

// ─── Code Assist wire shapes ───────────────────────────────────────────
//
// `cloudcode-pa.googleapis.com/v1internal:*` — undocumented, so loose and
// read defensively like the usage endpoints.

// `:loadCodeAssist`. The project the account is onboarded to (a managed
// one for individual plans, the operator's own for Standard / Enterprise).
export const LoadCodeAssistResponseSchema = z.object({
  cloudaicompanionProject: z.unknown().optional(),
  currentTier: z.unknown().optional()
})
export type LoadCodeAssistResponse = z.infer<typeof LoadCodeAssistResponseSchema>

// `:retrieveUserQuota` buckets. `remainingFraction` is 1..0 of the window
// left; `modelId` names the model it binds.
export const QuotaBucketSchema = z.object({
  modelId: z.string().nonempty().optional(),
  tokenType: z.string().nonempty().optional(),
  remainingFraction: z.number().optional(),
  remainingAmount: z.string().nonempty().optional(),
  resetTime: z.string().nonempty().optional()
})
export type QuotaBucket = z.infer<typeof QuotaBucketSchema>

export const RetrieveUserQuotaResponseSchema = z.object({
  buckets: z.array(QuotaBucketSchema).default([])
})
export type RetrieveUserQuotaResponse = z.infer<typeof RetrieveUserQuotaResponseSchema>
