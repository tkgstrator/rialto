/** Which addresses may be saved as a base URL. */
import { describe, expect, test } from 'bun:test'
import { validateBaseUrl } from '@/api/admin/url-policy'
import { GatewayError } from '@/core/ir'
import type { ApiKeyVendor } from '@/core/vendors'
import { withEnv } from '../core/env-vars'

const SETTING = 'RIALTO_ALLOW_PRIVATE_UPSTREAMS'

const refusalOf = (url: string, vendor: ApiKeyVendor = 'openai_compat'): string | null => {
  try {
    validateBaseUrl(url, vendor)
    return null
  } catch (error) {
    if (!(error instanceof GatewayError)) throw error
    expect(error.status).toBe(400)
    return error.message
  }
}

const PRIVATE = [
  'http://127.0.0.1:8000/v1',
  'http://0x7f.1/v1',
  'http://10.0.0.5/v1',
  'http://192.168.1.50:8000/v1',
  'http://100.64.1.2/v1',
  'http://198.18.0.1/v1',
  'http://[::1]:8000/v1',
  'http://[fd7a:115c:a1e0::1]/v1'
]

const FORBIDDEN = [
  'http://169.254.169.254/latest',
  'http://100.100.100.200/latest',
  'http://0.0.0.0/v1',
  'http://224.0.0.1/v1',
  'http://[fe80::1]/v1',
  'http://[fd00:ec2::254]/latest',
  'http://[::ffff:127.0.0.1]/v1',
  'http://[64:ff9b::a9fe:a9fe]/latest',
  'http://metadata.google.internal/v1'
]

describe('an address', () => {
  test.each(PRIVATE)('%s needs the setting, exactly "true"', async (url) => {
    for (const value of [undefined, 'false', 'TRUE', '1']) {
      await withEnv({ [SETTING]: value }, () => expect(refusalOf(url)).toContain(`${SETTING}=true`))
    }
    await withEnv({ [SETTING]: 'true' }, () => expect(refusalOf(url)).toBeNull())
  })

  test.each(FORBIDDEN)('%s is refused whatever the setting', async (url) => {
    for (const value of [undefined, 'true']) {
      await withEnv({ [SETTING]: value }, () => expect(refusalOf(url)).toContain('not allowed'))
    }
  })

  test('a private one is for openai_compat only, which the setting does not change', async () => {
    for (const value of [undefined, 'true']) {
      await withEnv({ [SETTING]: value }, () =>
        expect(refusalOf('https://10.0.0.5/v1', 'anthropic')).toContain('only allowed for openai_compat')
      )
    }
  })

  test('a public one, or a name, is taken without the setting', async () => {
    await withEnv({ [SETTING]: undefined }, () => {
      for (const url of ['https://8.8.8.8/v1', 'https://[2606:4700::1111]/v1', 'https://api.example.com/v1']) {
        expect(refusalOf(url)).toBeNull()
        expect(refusalOf(url, 'openai')).toBeNull()
      }
    })
  })
})
