/**
 * Carrying a vendor's opaque reasoning state through another vendor's
 * format.
 *
 * Vendors sign or encrypt their reasoning and expect it back on the next
 * turn, most importantly between a tool call and its result. Every surface
 * has one field for such a value. When the reasoning came from the surface's
 * own vendor the value goes in as it is; otherwise it is wrapped with a note
 * of whose it is, so the next request can hand it to the right vendor and
 * the others can ignore it.
 */
import type { SharedV4ProviderMetadata, SharedV4ProviderOptions } from '@ai-sdk/provider'

const FIELDS = [
  { provider: 'anthropic', field: 'signature' },
  { provider: 'anthropic', field: 'redactedData' },
  { provider: 'openai', field: 'reasoningEncryptedContent' },
  { provider: 'google', field: 'thoughtSignature' }
] as const

type NativeProvider = (typeof FIELDS)[number]['provider']

const MARKER = 'rialto'
// Six bytes, so this is exactly how the base64 of any wrapped value begins.
const MARKER_BASE64 = Buffer.from(MARKER).toString('base64')

const wrap = (provider: string, field: string, value: string): string =>
  Buffer.from([MARKER, provider, field, value].join(':')).toString('base64')

const unwrap = (signature: string): { provider: string; field: string; value: string } | null => {
  if (!signature.startsWith(MARKER_BASE64)) return null
  const [marker, provider, field, ...rest] = Buffer.from(signature, 'base64').toString('utf8').split(':')
  const known = FIELDS.some((entry) => entry.provider === provider && entry.field === field)
  return marker === MARKER && known ? { provider, field, value: rest.join(':') } : null
}

/** The value for the surface's signature field; undefined when there is none. */
export const signatureOf = (
  metadata: SharedV4ProviderMetadata | undefined,
  native: NativeProvider
): string | undefined => {
  if (metadata === undefined) return undefined
  const [found] = FIELDS.flatMap(({ provider, field }) => {
    const value = metadata[provider]?.[field]
    return typeof value === 'string' && value.length > 0 ? [{ provider, field, value }] : []
  })
  if (found === undefined) return undefined
  const isNative = found.provider === native && found.field !== 'redactedData'
  return isNative ? found.value : wrap(found.provider, found.field, found.value)
}

/** The reverse: a signature a client sent back, as options for its vendor. */
export const optionsFromSignature = (
  signature: string | null | undefined,
  native: NativeProvider
): SharedV4ProviderOptions | undefined => {
  if (signature === undefined || signature === null || signature.length === 0) return undefined
  const foreign = unwrap(signature)
  if (foreign !== null) return { [foreign.provider]: { [foreign.field]: foreign.value } }
  const [own] = FIELDS.filter((entry) => entry.provider === native)
  return { [native]: { [own.field]: signature } }
}
