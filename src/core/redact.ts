/**
 * Keeping credentials out of what is logged or passed on.
 *
 * Error messages are written by vendors, drivers and CLIs, and any of them
 * may quote the key or connection string it was given.
 */

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  // The user and password of a connection string.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi, '$1[key]@'],
  // The scheme and what follows it; the general rule below stops at the space.
  [
    /\b((?:proxy-)?authorization)(["']?\s*[:=]\s*)["']?(?:Basic|Digest|Negotiate|Token|ApiKey)\s+[^\s"',;&}]+["']?/gi,
    '$1=[key]'
  ],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[key]'],
  // Long enough to be a credential. Also hides a word like "authentication".
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, '[key]'],
  [/\b(?:sk|rk|pk|gsk|rlt|key)[-_][A-Za-z0-9_*+/=-]+(?:\.[A-Za-z0-9_*+/=-]+)*/gi, '[key]'],
  // Rialto's own access tokens.
  [/\brialto_[A-Za-z0-9_-]{16,}/g, '[key]'],
  [/\bAIza[A-Za-z0-9_-]+/g, '[key]'],
  [/\bya29\.[A-Za-z0-9_-]+/g, '[key]'],
  // A JWT, whose first two segments are base64url JSON objects.
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, '[key]'],
  [
    /\b(x-api-key|x-goog-api-key|api[_-]?key|(?:access|refresh)[_-]?token|client[_-]?secret|password|secret|authorization)(["']?\s*[:=]\s*)["']?[^\s"',;&}]+["']?/gi,
    '$1=[key]'
  ],
  [/([?&]key=)[^\s&"']+/gi, '$1[key]']
]

// CLIs colour their output, and the escape codes end in a letter, so a key may
// follow one without a word boundary. Too loose for other text: it would also
// take the end of "task-1234".
const CLI_SECRETS = /sk-[\w-]{4,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|ya29\.[\w-]+|1\/\/[\w-]{20,}|bearer\s+\S+/gi

export const redactSecrets = (text: string): string =>
  SECRET_PATTERNS.reduce((redacted, [pattern, replacement]) => redacted.replace(pattern, replacement), text)

/** For what a CLI printed: everything above, and keys glued to other text. */
export const redactCliSecrets = (text: string): string => redactSecrets(text.replace(CLI_SECRETS, '[REDACTED]'))

const MAX_CAUSES = 5
const MAX_LABEL_CHARS = 100
const MAX_MESSAGE_CHARS = 1_000
const MAX_STACK_CHARS = 4_000

export interface ErrorDescription {
  name: string
  message: string
  code?: string
  stack?: string
  cause?: ErrorDescription
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const messageOf = (error: unknown): string => {
  if (!isRecord(error)) return String(error)
  // Only the message: other fields can hold whole requests and responses.
  return typeof error.message === 'string' ? error.message : 'no message'
}

/** Names and codes are free text to whoever throws. */
const labelOf = (text: string): string => redactSecrets(text).slice(0, MAX_LABEL_CHARS)

/**
 * An error and what caused it, fit for the log. Built field by field rather
 * than serialized, since SDK errors carry the request they were made for.
 */
export const describeError = (error: unknown, depth = MAX_CAUSES): ErrorDescription => {
  const fields = isRecord(error) ? error : {}
  const { name, code, stack, cause } = fields
  return {
    name: typeof name === 'string' ? labelOf(name) : typeof error,
    message: redactSecrets(messageOf(error)).slice(0, MAX_MESSAGE_CHARS),
    ...(typeof code === 'string' && { code: labelOf(code) }),
    ...(typeof stack === 'string' && { stack: redactSecrets(stack).slice(0, MAX_STACK_CHARS) }),
    // Bounded, as a chain may loop back on itself.
    ...(cause !== undefined && cause !== null && depth > 1 && { cause: describeError(cause, depth - 1) })
  }
}
