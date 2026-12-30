/** /api/accounts: storing, changing and deleting upstream credentials. */
import { describe, expect, test } from 'bun:test'
import { AccountListSchema, AccountResultSchema } from '@/app/api-client'
import { decryptSecret } from '@/core/crypto'
import dayjs from '@/lib/dayjs'
import { sk, urlWithLogin } from '../synthetic-secrets'
import { claudeKey, NOW, read, setup } from './admin-helpers'

describe('accounts', () => {
  test('the secret is stored sealed and never returned', async () => {
    const { call, accounts } = setup()
    const response = await call('POST', '/accounts', claudeKey)
    const text = await response.clone().text()
    const { account } = await read(AccountResultSchema, response)
    expect(account).toMatchObject({ hasSecret: true, priority: 100, enabled: true, authStatus: 'unknown' })
    const sealed = accounts.get(account.id).secretEnc
    expect(sealed === null ? null : decryptSecret(sealed)).toBe(sk('ant', 'very', 'secret'))

    const listed = await call('GET', '/accounts')
    for (const body of [text, await listed.clone().text()]) {
      expect(body).not.toContain('secretEnc')
      expect(body).not.toContain('very-secret')
      expect(body).not.toContain(String(sealed))
    }
    expect((await read(AccountListSchema, listed)).accounts).toHaveLength(1)
  })

  test('a CLI harness account derives configDir server-side and refuses operator-supplied configDir', async () => {
    const { call } = setup()
    const rejected = await call('POST', '/accounts', {
      kind: 'cli_harness',
      name: 'cc',
      vendor: 'claude_cli',
      configDir: '/etc/shadow'
    })
    expect(rejected.status).toBe(400)

    const { account } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'cli_harness', name: 'cc', vendor: 'claude_cli' })
    )
    expect(account).toMatchObject({
      hasSecret: false,
      configDir: `claude_cli/${account.id}`,
      baseUrl: null
    })
    expect((await call('PATCH', `/accounts/${account.id}`, { secret: 'x', expectedVersion: 0 })).status).toBe(400)
    const moved = { configDir: '/tmp/other', expectedVersion: 0 }
    expect((await call('PATCH', `/accounts/${account.id}`, moved)).status).toBe(400)
  })

  test.each([
    ['a CLI vendor on an API key account', { ...claudeKey, vendor: 'claude_cli' }],
    ['an API vendor on a CLI account', { kind: 'cli_harness', name: 'x', vendor: 'openai' }],
    ['a secret on a CLI account', { kind: 'cli_harness', name: 'x', vendor: 'agy_cli', apiKey: 'k' }],
    ['openai_compat without a base URL', { ...claudeKey, vendor: 'openai_compat' }],
    ['a base URL that is not http', { ...claudeKey, baseUrl: 'file:///etc/passwd' }],
    ['no key', { kind: 'api_key', name: 'x', vendor: 'openai' }],
    ['embedded username in baseUrl', { ...claudeKey, baseUrl: 'https://user@proxy.example.com' }],
    [
      'embedded credentials in baseUrl',
      { ...claudeKey, baseUrl: urlWithLogin('https', 'user', 'pass', 'proxy.example.com') }
    ],
    ['plain http for anthropic', { ...claudeKey, baseUrl: 'http://proxy.example.com' }],
    ['loopback host for anthropic', { ...claudeKey, baseUrl: 'https://127.0.0.1:8080' }],
    ['localhost for openai', { ...claudeKey, vendor: 'openai', baseUrl: 'https://localhost:8080' }],
    ['RFC1918 host for gemini', { ...claudeKey, vendor: 'gemini', baseUrl: 'https://192.168.1.10/v1' }],
    ['Tailscale IP for anthropic', { ...claudeKey, baseUrl: 'https://100.64.1.2/v1' }],
    ['Tailscale domain for anthropic', { ...claudeKey, baseUrl: 'https://mac.tailnet.ts.net/v1' }],
    ['AWS IMDS for openai_compat', { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://169.254.169.254/latest' }],
    ['IPv6 link-local for openai_compat', { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://[fe80::1]/v1' }],
    [
      'GCP metadata host for openai_compat',
      { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://metadata.google.internal/computeMetadata' }
    ],
    ['0.0.0.0 for openai_compat', { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://0.0.0.0:8080/v1' }],
    [
      'IPv4-mapped IPv6 metadata for openai_compat',
      { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://[::ffff:169.254.169.254]/latest' }
    ]
  ])('refuses %s', async (_name, body) => {
    const { call, accounts } = setup()
    expect((await call('POST', '/accounts', body)).status).toBe(400)
    expect(accounts.rows.size).toBe(0)
  })

  test('allows local, RFC1918, and Tailscale baseUrls for openai_compat', async () => {
    const { call } = setup()
    for (const [index, baseUrl] of [
      'http://127.0.0.1:8000/v1',
      'http://localhost:11434/v1',
      'http://192.168.1.50:8000/v1',
      'https://mac-studio.tailnet.ts.net:8000/v1'
    ].entries()) {
      const response = await call('POST', '/accounts', {
        kind: 'api_key',
        name: `compat-${index}`,
        vendor: 'openai_compat',
        apiKey: 'local-key',
        baseUrl
      })
      expect(response.status).toBe(201)
    }
  })

  test('changing baseUrl origin on PATCH requires a new secret when a secret is stored', async () => {
    const { call, accounts } = setup()
    const { account } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { ...claudeKey, baseUrl: 'https://proxy-a.example.com/v1' })
    )

    // Same origin, different path: allowed without a new secret.
    const sameOrigin = await call('PATCH', `/accounts/${account.id}`, {
      baseUrl: 'https://proxy-a.example.com/v2',
      expectedVersion: 0
    })
    expect(sameOrigin.status).toBe(200)

    // Different host without a new secret: refused.
    const diffHost = await call('PATCH', `/accounts/${account.id}`, {
      baseUrl: 'https://evil.example.com/v2',
      expectedVersion: 1
    })
    expect(diffHost.status).toBe(400)

    // Different port without a new secret: refused.
    const diffPort = await call('PATCH', `/accounts/${account.id}`, {
      baseUrl: 'https://proxy-a.example.com:8443/v2',
      expectedVersion: 1
    })
    expect(diffPort.status).toBe(400)

    // Clearing baseUrl back to vendor default without a new secret: refused.
    const clearedUrl = await call('PATCH', `/accounts/${account.id}`, { baseUrl: null, expectedVersion: 1 })
    expect(clearedUrl.status).toBe(400)

    // Different host WITH a new secret: allowed and seals the new secret.
    const withNewSecret = await read(
      AccountResultSchema,
      await call('PATCH', `/accounts/${account.id}`, {
        baseUrl: 'https://proxy-b.example.com/v1',
        secret: sk('ant', 'rotated', 'secret'),
        expectedVersion: 1
      })
    )
    expect(withNewSecret.account.baseUrl).toBe('https://proxy-b.example.com/v1')
    const sealed = accounts.get(account.id).secretEnc
    expect(sealed === null ? null : decryptSecret(sealed)).toBe(sk('ant', 'rotated', 'secret'))
  })

  test('a taken name is a 409, not a crash', async () => {
    const { call } = setup()
    const first = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    const response = await call('POST', '/accounts', claudeKey)
    expect(response.status).toBe(409)
    expect(await response.text()).toContain('already in use')

    const second = await read(AccountResultSchema, await call('POST', '/accounts', { ...claudeKey, name: 'claude-2' }))
    const conflictPatch = await call('PATCH', `/accounts/${second.account.id}`, {
      name: first.account.name,
      expectedVersion: 0
    })
    expect(conflictPatch.status).toBe(409)
    expect(await conflictPatch.text()).toContain('already in use')
  })

  test('PATCH enforces optimistic concurrency with expectedVersion and returns 409 on stale writes', async () => {
    const { call } = setup()
    const created = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    expect(created.account.version).toBe(0)

    // Matching expectedVersion succeeds and increments version.
    const firstPatch = await read(
      AccountResultSchema,
      await call('PATCH', `/accounts/${created.account.id}`, {
        priority: 50,
        expectedVersion: created.account.version
      })
    )
    expect(firstPatch.account.priority).toBe(50)
    expect(firstPatch.account.version).toBe(1)

    // Reusing the stale expectedVersion returns 409.
    const stalePatch = await call('PATCH', `/accounts/${created.account.id}`, {
      secret: sk('ant', 'stale', 'rotation'),
      expectedVersion: created.account.version
    })
    expect(stalePatch.status).toBe(409)
    expect(await stalePatch.text()).toContain('modified concurrently')
  })

  test('replacing the secret forgets the old refusal and cooldown', async () => {
    const { call, accounts, cleared } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    accounts.put({
      ...accounts.get(account.id),
      authStatus: 'invalid',
      authError: 'refused',
      cooldownUntil: dayjs(NOW + 60_000).toDate(),
      cooldownReason: 'limit'
    })

    const renamed = await read(
      AccountResultSchema,
      await call('PATCH', `/accounts/${account.id}`, { name: 'c2', expectedVersion: 0 })
    )
    expect(renamed.account).toMatchObject({ authStatus: 'invalid', cooldownReason: 'limit' })
    expect(cleared).toEqual([])

    const rotated = await read(
      AccountResultSchema,
      await call('PATCH', `/accounts/${account.id}`, { secret: 'new', expectedVersion: 1 })
    )
    expect(rotated.account).toMatchObject({
      authStatus: 'unknown',
      authError: null,
      authCheckedAt: dayjs(NOW).toISOString(),
      cooldownUntil: null
    })
    expect(cleared).toEqual([account.id])
  })

  test('clear-cooldown goes through the pool', async () => {
    const { call, accounts, cleared } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    accounts.put({ ...accounts.get(account.id), cooldownUntil: dayjs(NOW + 60_000).toDate() })
    const result = await read(AccountResultSchema, await call('POST', `/accounts/${account.id}/clear-cooldown`))
    expect(result.account.cooldownUntil).toBeNull()
    expect(cleared).toEqual([account.id])
    expect((await call('POST', '/accounts/nope/clear-cooldown')).status).toBe(404)
  })

  test('a cooldown that has passed reads as none, and unreadable quota as unknown', async () => {
    const { call, accounts } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    accounts.put({
      ...accounts.get(account.id),
      cooldownUntil: dayjs(NOW - 1).toDate(),
      cooldownReason: 'old',
      quotaJson: { nonsense: true }
    })
    const [listed] = (await read(AccountListSchema, await call('GET', '/accounts'))).accounts
    expect(listed).toMatchObject({ cooldownUntil: null, cooldownReason: null, quotaJson: null })
  })

  test('deleting', async () => {
    const { call, accounts, evicted } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    expect((await call('DELETE', `/accounts/${account.id}`)).status).toBe(200)
    expect(accounts.rows.size).toBe(0)
    expect(evicted).toEqual([account.id])
    expect((await call('DELETE', `/accounts/${account.id}`)).status).toBe(404)
  })
})
