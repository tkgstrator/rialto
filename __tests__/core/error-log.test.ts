/** A 5xx tells the client nothing, so the log has to tell the operator. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import type { AdminAccountStore } from '@/api/admin/accounts'
import { GatewayError } from '@/core/ir'
import { describeError, redactCliSecrets, redactSecrets } from '@/core/redact'
import { logger } from '@/logger'
import { createServer } from '@/server'
import { TOKEN } from '../gateway/helpers'
import { basicCredentials, googleKey, googleToken, jwt, sk, urlWithLogin } from '../synthetic-secrets'
import { withEnv } from './env-vars'

const logged = spyOn(logger, 'error')
afterEach(() => {
  logged.mockClear()
})

const failureLines = (): unknown[] =>
  logged.mock.calls.filter(([, message]) => String(message).endsWith('request failed')).map(([line]) => line)

const API_KEY = sk('ant', 'api03', 'topsecret')
const TOKEN_JWT = jwt('eyJhbGciOi', 'eyJzdWIiOi', 'c2ln')
const GOOGLE_KEY = googleKey('SyD1234567890')
const DB_PASSWORD = 'hunter2'
const OTHER_PASSWORD = ['super', 'secret'].join('-')
const SECRETS = [API_KEY, TOKEN_JWT, DB_PASSWORD, GOOGLE_KEY, OTHER_PASSWORD]
const BASIC = basicCredentials('user', DB_PASSWORD)

const createFailure = (): Error => {
  const url = urlWithLogin('postgres', 'rialto', DB_PASSWORD, 'db:5432/x')
  const driver = Object.assign(new Error(`connect ${url} failed, password=${OTHER_PASSWORD}`), {
    code: 'ECONNREFUSED'
  })
  const middle = new Error(`Authorization: Bearer ${TOKEN_JWT}`, { cause: driver })
  return new Error(`no route for ${API_KEY} or ${GOOGLE_KEY}`, { cause: middle })
}

const failing = (failure: unknown) =>
  createServer({
    clientAuth: async (c, next) => {
      c.set('accessToken', TOKEN)
      await next()
    },
    gateway: {
      store: {
        findRoute: async () => null,
        listEnabledRoutes: () => Promise.reject(failure),
        saveLog: async () => undefined
      }
    }
  })

describe('a 5xx in the log', () => {
  test('has the request id, the causes and where they were thrown, without secrets', async () => {
    const response = await failing(createFailure()).request('/v1/models', { headers: { 'x-request-id': 'req-42' } })
    expect(response.status).toBe(500)
    expect(response.headers.get('x-request-id')).toBe('req-42')
    const lines = failureLines()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      reqId: 'req-42',
      method: 'GET',
      path: '/v1/models',
      code: 'internal_error',
      status: 500,
      err: {
        name: 'Error',
        message: expect.stringContaining('no route for [key]'),
        stack: expect.stringContaining('error-log.test.ts'),
        cause: {
          stack: expect.stringContaining('error-log.test.ts'),
          cause: { code: 'ECONNREFUSED', message: expect.stringContaining('postgres://[key]@db:5432/x') }
        }
      }
    })
    const line = JSON.stringify(lines[0])
    const body = await response.text()
    for (const secret of SECRETS) {
      expect(line).not.toContain(secret)
      expect(body).not.toContain(secret)
    }
    expect(body).not.toContain('postgres')
  })

  test('has the cause of a GatewayError as well', async () => {
    const error = new GatewayError('upstream_error', 'The upstream failed to answer.', { cause: createFailure() })
    expect((await failing(error).request('/v1/models')).status).toBe(502)
    expect(failureLines()[0]).toMatchObject({
      reqId: expect.any(String),
      code: 'upstream_error',
      err: { cause: { cause: { cause: { code: 'ECONNREFUSED' } } } }
    })
  })

  test('is written the same way for the admin API', async () => {
    const accounts: Pick<AdminAccountStore, 'list'> = { list: () => Promise.reject(createFailure()) }
    const unused = () => Promise.reject(new Error('not used'))
    const app = createServer({
      admin: {
        accounts: { ...accounts, find: unused, findMany: unused, create: unused, update: unused, remove: unused }
      }
    })
    await withEnv({ RIALTO_ADMIN_TOKEN: 'admin' }, async () => {
      const response = await app.request('/api/accounts', {
        headers: { authorization: 'Bearer admin', 'x-request-id': 'req-43' }
      })
      expect(response.status).toBe(500)
    })
    const [line] = failureLines()
    expect(line).toMatchObject({ reqId: 'req-43', path: '/api/accounts', err: { cause: { cause: {} } } })
    for (const secret of SECRETS) expect(JSON.stringify(line)).not.toContain(secret)
  })

  test('a 4xx is not worth one', async () => {
    const response = await failing(new GatewayError('not_found', 'No')).request('/v1/models')
    expect(response.status).toBe(404)
    expect(failureLines()).toEqual([])
  })
})

describe('describeError', () => {
  test('leaves out what SDK errors carry along, and survives odd values', () => {
    const error = Object.assign(new Error('failed'), {
      requestBodyValues: { prompt: 'user-words' },
      responseBody: 'body'
    })
    expect(JSON.stringify(describeError(error))).not.toContain('user-words')
    expect(describeError(`plain ${sk('secret', 'key')}`)).toEqual({ name: 'string', message: 'plain [key]' })
    expect(describeError({ detail: 'user-words' })).toEqual({ name: 'object', message: 'no message' })
    expect(describeError(undefined).message).toBe('undefined')
  })

  test('the name and code are cleaned and cut like the message', () => {
    const error = Object.assign(new Error('failed'), { name: API_KEY, code: 'x'.repeat(5_000) })
    const { name, code } = describeError(error)
    expect(name).toBe('[key]')
    expect(code).toHaveLength(100)
    expect(describeError(Object.assign(new Error('failed'), { code: `password=${DB_PASSWORD}` })).code).toBe(
      'password=[key]'
    )
  })

  test('stops in a chain that loops', () => {
    const error = new Error('a')
    error.cause = error
    expect(JSON.stringify(describeError(error)).match(/"cause"/g)).toHaveLength(4)
  })
})

test('redactSecrets', () => {
  const cases: [string, string][] = [
    [`token rialto_${'a'.repeat(43)}`, 'token [key]'],
    ['{"apiKey":"abc123","n":1}', '{"apiKey=[key],"n":1}'],
    ['GET /v1beta/models?key=abc&alt=sse', 'GET /v1beta/models?key=[key]&alt=sse'],
    [googleToken('a0Af_x'), '[key]'],
    [`Authorization: Basic ${BASIC}, then`, 'Authorization=[key], then'],
    [`{"authorization":"Basic ${BASIC}=="}`, '{"authorization=[key]}'],
    [`proxy-authorization=basic ${BASIC}`, 'proxy-authorization=[key]'],
    [`rejected Basic ${BASIC}==, retry`, 'rejected [key], retry'],
    [`basic ${BASIC}`, '[key]'],
    ['Basic usage', 'Basic usage'],
    ['at handler (/app/src/server.ts:49:7)', 'at handler (/app/src/server.ts:49:7)']
  ]
  for (const [raw, clean] of cases) expect(redactSecrets(raw)).toBe(clean)
})

test('redactCliSecrets also finds keys glued to other text, and what redactSecrets finds', () => {
  const red = '\u001b[31m'
  const refresh = ['1', '', 'x'.repeat(24)].join('/')
  const cases: [string, string][] = [
    [`${red}${API_KEY} is wrong`, `${red}[REDACTED] is wrong`],
    [`Bearer ${TOKEN_JWT}`, '[REDACTED]'],
    [`${googleToken('a0Af_x')} and ${refresh}`, '[REDACTED] and [REDACTED]'],
    [`refused ${GOOGLE_KEY}`, 'refused [key]'],
    [`connect ${urlWithLogin('postgres', 'rialto', DB_PASSWORD, 'db:5432/x')}`, 'connect postgres://[key]@db:5432/x'],
    ['Not logged in. Please run /login', 'Not logged in. Please run /login']
  ]
  for (const [raw, clean] of cases) expect(redactCliSecrets(raw)).toBe(clean)
})
