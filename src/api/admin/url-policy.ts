/**
 * Outbound baseUrl validation: blocks credential leakage, cloud metadata,
 * link-local hosts, and non-HTTPS / private destinations for public API
 * vendors while still allowing local and Tailscale endpoints for openai_compat.
 */
import { GatewayError } from '@/core/ir'

export type ApiKeyVendor = 'anthropic' | 'openai' | 'gemini' | 'openai_compat'

const METADATA_HOSTS: ReadonlySet<string> = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
  'fd00:ec2::254'
])

const PRIVATE_SUFFIXES = ['.localhost', '.ts.net', '.local', '.internal', '.lan', '.home.arpa'] as const

const parseUrl = (rawUrl: string): URL => {
  try {
    return new URL(rawUrl)
  } catch (cause) {
    throw new GatewayError('invalid_request', 'baseUrl: must be a valid URL', { cause })
  }
}

const normalizeHost = (hostname: string): string => {
  const lower = hostname.toLowerCase()
  const unwrapped = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
  return unwrapped.replace(/\.+$/, '')
}

const parseIpv4 = (host: string): [number, number, number, number] | null => {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null
  return [octets[0], octets[1], octets[2], octets[3]]
}

/** Extracts the IPv4 octets from an IPv4-mapped IPv6 literal (`::ffff:...`). */
const extractMappedIpv4 = (host: string): [number, number, number, number] | null => {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
  if (dotted !== null) return parseIpv4(dotted[1])
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (hex === null) return null
  const hi = Number.parseInt(hex[1], 16)
  const lo = Number.parseInt(hex[2], 16)
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]
}

const ipv4OctetsOf = (host: string): [number, number, number, number] | null => {
  const direct = parseIpv4(host)
  return direct === null ? extractMappedIpv4(host) : direct
}

const isAlwaysBlockedHost = (host: string, octets: [number, number, number, number] | null): boolean => {
  if (host.length === 0) return true
  if (METADATA_HOSTS.has(host) || host.endsWith('.metadata.google.internal')) return true
  if (host === '::' || /^0(:0)*$/.test(host)) return true
  if (/^fe[89ab][0-9a-f](:|$)/.test(host)) return true
  if (octets === null) return false
  // 0.0.0.0/8 (unspecified) and 169.254.0.0/16 (link-local / cloud IMDS).
  return octets[0] === 0 || (octets[0] === 169 && octets[1] === 254)
}

const isPrivateIpv4 = ([a, b]: [number, number, number, number]): boolean =>
  a === 127 ||
  a === 10 ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  // CGNAT / Tailscale (100.64.0.0/10).
  (a === 100 && b >= 64 && b <= 127)

const isPrivateOrLocalHost = (host: string, octets: [number, number, number, number] | null): boolean => {
  if (octets !== null) return isPrivateIpv4(octets)
  if (host === 'localhost' || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true
  if (host === '::1' || /^(0:){7}1$/.test(host)) return true
  // Unique local IPv6 (fc00::/7, includes Tailscale fd7a:115c:a1e0::/48).
  if (/^f[cd][0-9a-f]{2}(:|$)/.test(host)) return true
  // Bare internal hostnames (e.g. `omlx`, `ollama`) have no dot and are not IPv6.
  return !host.includes('.') && !host.includes(':')
}

export const originOf = (baseUrl: string | null): string | null => {
  if (baseUrl === null) return null
  try {
    return new URL(baseUrl).origin
  } catch {
    return baseUrl
  }
}

export const validateBaseUrl = (rawUrl: string, vendor: ApiKeyVendor): void => {
  const url = parseUrl(rawUrl)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GatewayError('invalid_request', 'baseUrl: must use http:// or https://')
  }
  if (url.username !== '' || url.password !== '') {
    throw new GatewayError('invalid_request', 'baseUrl: must not contain embedded credentials')
  }
  const host = normalizeHost(url.hostname)
  const octets = ipv4OctetsOf(host)
  if (isAlwaysBlockedHost(host, octets)) {
    throw new GatewayError('invalid_request', 'baseUrl: link-local and cloud metadata hosts are not allowed')
  }
  if (vendor !== 'openai_compat') {
    if (url.protocol !== 'https:') {
      throw new GatewayError('invalid_request', 'baseUrl: must use https:// for this vendor')
    }
    if (isPrivateOrLocalHost(host, octets)) {
      throw new GatewayError(
        'invalid_request',
        'baseUrl: private, Tailscale, and loopback hosts are only allowed for openai_compat accounts'
      )
    }
  }
}
