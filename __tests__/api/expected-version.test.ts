/** An edit has to say which version it was made from. */
import { describe, expect, test } from 'bun:test'
import { claudeKey, setup } from './admin-helpers'

const ROUTE = { modelName: 'sonnet', targets: [{ vendor: 'openai', upstreamModel: 'gpt' }] }

type Edit = [name: string, create: [path: string, body: object], method: string, suffix: string, changes: object]

const EDITS: Edit[] = [
  ['PATCH /tokens/:id', ['/tokens', { name: 't' }], 'PATCH', '', { rpmLimit: 5 }],
  ['POST /tokens/:id/rotate', ['/tokens', { name: 't' }], 'POST', '/rotate', {}],
  ['PATCH /models/:id', ['/models', ROUTE], 'PATCH', '', { enabled: false }],
  ['PATCH /accounts/:id', ['/accounts', claudeKey], 'PATCH', '', { priority: 5 }],
  ['PATCH /accounts/:id with a secret', ['/accounts', claudeKey], 'PATCH', '', { secret: 'new' }]
]

describe.each(EDITS)('%s', (_name, [collection, body], method, suffix, changes) => {
  const create = async () => {
    const admin = setup()
    expect((await admin.call('POST', collection, body)).status).toBe(201)
    const rows = { '/tokens': admin.tokens, '/models': admin.models }[collection]
    const table = rows === undefined ? admin.accounts : rows
    const [id] = table.rows.keys()
    const edit = (sent?: object) => admin.call(method, `${collection}/${id}${suffix}`, sent)
    return { edit, version: () => table.get(id).version }
  }

  test('without a version is a 400 that changes nothing', async () => {
    const { edit, version } = await create()
    const response = await edit(changes)
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toContain('expectedVersion')
    expect((await edit()).status).toBe(400)
    expect(version()).toBe(0)
  })

  test.each([-1, 0.5, '0', null])('with version %p is a 400', async (expectedVersion) => {
    const { edit, version } = await create()
    expect((await edit({ ...changes, expectedVersion })).status).toBe(400)
    expect(version()).toBe(0)
  })

  test('twice from one version: one is made, the other is a 409', async () => {
    const { edit, version } = await create()
    const responses = await Promise.all([1, 2].map(() => edit({ ...changes, expectedVersion: 0 })))
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409])
    expect(version()).toBe(1)
    expect((await edit({ ...changes, expectedVersion: 1 })).status).toBe(200)
  })
})
