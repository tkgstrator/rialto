/**
 * Outbound baseUrl validation: blocks credential leakage, cloud metadata,
 * link-local hosts, and non-HTTPS / private destinations for public API
 * vendors. Local and Tailscale endpoints are for openai_compat, and by address
 * only where RIALTO_ALLOW_PRIVATE_UPSTREAMS lets requests through to them.
 */
import { isIP } from 'node:net'
import { type AddressKind, kindOfAddress } from '@/core/ip-policy'
import { GatewayError } from '@/core/ir'
import type { ApiKeyVendor } from '@/core/vendors'
import { allowsPrivateUpstreams } from '@/gateway/sdk/upstream-fetch'

const METADATA_HOSTS: ReadonlySet<string> = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal'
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

const isMetadataHost = (host: string): boolean =>
  host.length === 0 || METADATA_HOSTS.has(host) || host.endsWith('.metadata.google.internal')

const isPrivateName = (host: string): boolean =>
  host === 'localhost' ||
  PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix)) ||
  // Bare internal hostnames (e.g. `omlx`, `ollama`) have no dot.
  !host.includes('.')

/**
 * An address is judged by the list the connection is judged by, so nothing
 * is saved here that every request would then refuse. What a name resolves
 * to can change, and is left to that later check.
 */
const kindOfHost = (host: string): AddressKind => {
  if (isIP(host) !== 0) return kindOfAddress(host)
  if (isMetadataHost(host)) return 'forbidden'
  return isPrivateName(host) ? 'private' : 'public'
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
  const kind = kindOfHost(host)
  if (kind === 'forbidden') {
    throw new GatewayError('invalid_request', 'baseUrl: link-local, cloud metadata and reserved hosts are not allowed')
  }
  if (vendor !== 'openai_compat') {
    if (url.protocol !== 'https:') {
      throw new GatewayError('invalid_request', 'baseUrl: must use https:// for this vendor')
    }
    if (kind === 'private') {
      throw new GatewayError(
        'invalid_request',
        'baseUrl: private, Tailscale, and loopback hosts are only allowed for openai_compat accounts'
      )
    }
  }
  if (kind === 'private' && isIP(host) !== 0 && !allowsPrivateUpstreams()) {
    throw new GatewayError(
      'invalid_request',
      'baseUrl: private and loopback addresses are refused unless the server is started with RIALTO_ALLOW_PRIVATE_UPSTREAMS=true'
    )
  }
}
