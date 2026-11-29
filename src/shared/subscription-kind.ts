/**
 * A subscription seat's vendor, where the codebase needs to know it.
 *
 * One definition rather than a `'claude' | 'codex'` literal at each site:
 * adding a third vendor used to mean editing a dozen unions and every
 * `kind === 'claude'` branch that went with them, and each one missed is a
 * silent behaviour change (a Gemini account read as Codex, or as unknown).
 *
 * Lives in `shared/` because both sides ask: the server sniffs a provider's
 * vendor from its base URL to pick an exchange, a usage endpoint or a plan
 * weight, and the browser names the same vendors on the Providers screen.
 * Pure strings — no Prisma, no server imports.
 */

export type SubscriptionKind = 'claude' | 'codex' | 'gemini'

/**
 * The vendor a subscription provider's base URL belongs to, or null when it
 * belongs to none of them (a self-hosted proxy, a pre-Rialto import).
 *
 * Base URL rather than name: a provider renamed by the operator still
 * resolves, and a name is no fact about what answers at the other end.
 */
export const subscriptionKindOfBaseUrl = (apiBaseUrl: string): SubscriptionKind | null => {
  if (apiBaseUrl.includes('anthropic.com')) return 'claude'
  if (apiBaseUrl.includes('chatgpt.com') || apiBaseUrl.includes('openai.com/v1')) return 'codex'
  if (apiBaseUrl.includes('cloudcode-pa.googleapis.com')) return 'gemini'
  return null
}

/** The plan text each vendor puts in `SubAccount.plan`, keyed by kind. */
export const subscriptionKindName = (kind: SubscriptionKind): string =>
  kind === 'claude' ? 'Claude' : kind === 'codex' ? 'Codex' : 'Google'
