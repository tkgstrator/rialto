/**
 * Values shaped like credentials, for tests of what happens to those.
 *
 * Put together at run time: written out, a secret scanner would take each of
 * them for a leaked key.
 */

/** `sk-…`, as Anthropic and OpenAI write their keys. */
export const sk = (...parts: string[]): string => ['sk', ...parts].join('-')

export const jwt = (...segments: string[]): string => segments.join('.')

/** Google's API keys and access tokens. */
export const googleKey = (rest: string): string => ['AIza', rest].join('')
export const googleToken = (rest: string): string => ['ya29', rest].join('.')

/** What follows `Basic`: base64 of `user:password`. */
export const basicCredentials = (user: string, password: string): string =>
  Buffer.from([user, password].join(':')).toString('base64')

export const urlWithLogin = (scheme: string, user: string, password: string, rest: string): string =>
  [scheme, '://', user, ':', password, '@', rest].join('')
