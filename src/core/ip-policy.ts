/**
 * Which addresses an upstream may be reached at. Judged on the resolved
 * address: a public name can point anywhere.
 */
import { BlockList, isIP } from 'node:net'

type Subnet = readonly [address: string, prefix: number]

/** Never an upstream, whatever the settings: metadata services live here. */
const FORBIDDEN_V4: readonly Subnet[] = [
  ['0.0.0.0', 8],
  ['169.254.0.0', 16],
  // Alibaba Cloud's metadata service, inside the CGNAT range below.
  ['100.100.100.200', 32],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]
const FORBIDDEN_V6: readonly Subnet[] = [
  // Unspecified, and the retired form of an IPv4 address in an IPv6 one.
  ['::', 96],
  // IPv4-mapped, and the translated form that is easily mistaken for it. A
  // lookup gives an IPv4 address as such, so neither has an honest use here.
  ['::ffff:0:0', 96],
  ['::ffff:0:0:0', 96],
  // NAT64 for local use, whose IPv4 part can sit in several places.
  ['64:ff9b:1::', 48],
  ['fe80::', 10],
  // AWS's metadata service, inside the unique local range below.
  ['fd00:ec2::254', 128],
  ['ff00::', 8],
  // 6to4 and Teredo wrap an IPv4 address nobody would check.
  ['2002::', 16],
  ['2001::', 32]
]

const PRIVATE_V4: readonly Subnet[] = [
  ['10.0.0.0', 8],
  // Carrier-grade NAT, which Tailscale uses.
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15]
]
const PRIVATE_V6: readonly Subnet[] = [
  ['fc00::', 7],
  ['fec0::', 10]
]

const NAT64_PREFIX = '64:ff9b::'

interface SubnetList {
  has: (address: string, version: number) => boolean
}

/**
 * Two lists, because one would compare IPv4 addresses with the IPv4-mapped
 * subnet above, and all of them are in it.
 */
const subnetListOf = (v4: readonly Subnet[], v6: readonly Subnet[]): SubnetList => {
  const [list4, list6] = [new BlockList(), new BlockList()]
  for (const [address, prefix] of v4) {
    list4.addSubnet(address, prefix, 'ipv4')
    // The same hosts written as NAT64 addresses.
    list6.addSubnet(`${NAT64_PREFIX}${address}`, 96 + prefix, 'ipv6')
  }
  for (const [address, prefix] of v6) list6.addSubnet(address, prefix, 'ipv6')
  return {
    has: (address, version) => (version === 4 ? list4.check(address, 'ipv4') : list6.check(address, 'ipv6'))
  }
}

const FORBIDDEN = subnetListOf(FORBIDDEN_V4, FORBIDDEN_V6)
const PRIVATE = subnetListOf(PRIVATE_V4, PRIVATE_V6)
const LOOPBACK_V6 = subnetListOf([], [['::1', 128]])

export type AddressKind = 'public' | 'private' | 'forbidden'

/** Anything that is not an address counts as forbidden. */
export const kindOfAddress = (address: string): AddressKind => {
  const [bare] = address.split('%')
  const version = isIP(bare)
  if (version === 0) return 'forbidden'
  // The one address in ::/96 that is in use.
  if (version === 6 && LOOPBACK_V6.has(bare, version)) return 'private'
  if (FORBIDDEN.has(bare, version)) return 'forbidden'
  return PRIVATE.has(bare, version) ? 'private' : 'public'
}
