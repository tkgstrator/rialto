/** Every vendor resolves to a provider, and says for itself what it cannot serve. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { CanonicalChatRequest, CanonicalTool } from '@/core/ir'
import { API_KEY_VENDORS, CLI_VENDORS, VENDORS } from '@/core/vendors'
import { ApiKeyProvider, BaseProvider, CliProvider, getProvider } from '@/gateway/providers'
import type { Vendor } from '@/generated/prisma/client'
import { chatRequest } from '../harnesses/helpers'

const AGY_FLAG = 'RIALTO_ENABLE_AGY_CLI'
const flagBefore = process.env[AGY_FLAG]

beforeEach(() => {
  delete process.env[AGY_FLAG]
})

afterEach(() => {
  if (flagBefore === undefined) delete process.env[AGY_FLAG]
  else process.env[AGY_FLAG] = flagBefore
})

const vendorsWhere = (holds: (provider: BaseProvider) => boolean): Vendor[] =>
  VENDORS.filter((vendor) => holds(getProvider(vendor)))

const search = (args: Record<string, unknown>): CanonicalTool => ({
  type: 'provider',
  id: 'anthropic.web_search_20250305',
  name: 'web_search',
  args
})

describe('the provider hierarchy', () => {
  test.each([...VENDORS])('%s resolves to its own provider', (vendor) => {
    expect(getProvider(vendor)).toBeInstanceOf(BaseProvider)
    expect(getProvider(vendor).vendor).toBe(vendor)
  })

  test.each([...API_KEY_VENDORS])('%s is reached with an API key', (vendor) => {
    expect(getProvider(vendor)).toBeInstanceOf(ApiKeyProvider)
    expect(getProvider(vendor).kind).toBe('api_key')
  })

  test.each([...CLI_VENDORS])('%s is reached through its CLI', (vendor) => {
    expect(getProvider(vendor)).toBeInstanceOf(CliProvider)
    expect(getProvider(vendor).kind).toBe('cli_harness')
  })
})

describe('images', () => {
  test('come from the images API of these vendors', () => {
    expect(vendorsWhere((provider) => provider.supportsImages)).toEqual(['openai', 'gemini', 'openai_compat'])
  })

  test('come through chat from Gemini alone, and never from Imagen', () => {
    expect(vendorsWhere((provider) => provider.supportsImageChat('gemini-2.5-flash-image'))).toEqual(['gemini'])
    expect(getProvider('gemini').supportsImageChat('imagen-4.0-generate-001')).toBe(false)
  })
})

describe('refusing a target', () => {
  test('agy_cli is off unless the operator turns it on', () => {
    expect(getProvider('agy_cli').refuseTarget(chatRequest())).toContain(AGY_FLAG)
    process.env[AGY_FLAG] = 'true'
    expect(getProvider('agy_cli').refuseTarget(chatRequest())).toBeNull()
  })

  test.each<[string, Partial<CanonicalChatRequest>, string]>([
    ['JSON output', { responseFormat: { type: 'json' } }, 'Structured output'],
    ['stop sequences', { stopSequences: ['END'] }, 'Stop sequences'],
    ['an output limit', { maxOutputTokens: 10 }, 'output limit']
  ])('no CLI promises %s, though an API key does', (_term, overrides, reason) => {
    const request = chatRequest(overrides)
    process.env[AGY_FLAG] = 'true'
    for (const vendor of CLI_VENDORS) expect(getProvider(vendor).refuseTarget(request)).toContain(reason)
    for (const vendor of API_KEY_VENDORS) expect(getProvider(vendor).refuseTarget(request)).toBeNull()
  })

  test('a web search goes to the vendors that have one', () => {
    const request = chatRequest({ tools: [search({})] })
    expect(vendorsWhere((provider) => provider.refuseTarget(request) === null)).toEqual([
      'anthropic',
      'openai',
      'gemini'
    ])
  })

  test('a limited web search is never widened', () => {
    const request = chatRequest({ tools: [search({ allowedDomains: ['a.com'] })] })
    expect(getProvider('anthropic').refuseTarget(request)).toBeNull()
    expect(getProvider('openai').refuseTarget(request)).toBeNull()
    expect(getProvider('gemini').refuseTarget(request)).toContain('allowedDomains')
  })
})
