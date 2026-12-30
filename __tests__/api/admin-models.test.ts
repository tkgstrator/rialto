/** /api/models: which names clients may ask for, and who serves them. */
import { describe, expect, test } from 'bun:test'
import { AccountResultSchema, ModelListSchema, ModelResultSchema } from '@/app/api-client'
import { sk } from '../synthetic-secrets'
import { claudeKey, read, setup } from './admin-helpers'

describe('models', () => {
  const route = {
    modelName: 'sonnet',
    targets: [
      { vendor: 'openai', upstreamModel: 'fallback', priority: 20 },
      { vendor: 'anthropic', upstreamModel: 'claude-sonnet', priority: 10 }
    ]
  }

  test('create, list in priority order, patch and delete', async () => {
    const { call, models } = setup()
    const { model } = await read(ModelResultSchema, await call('POST', '/models', route))
    expect(model).toMatchObject({ modality: 'chat', supportsTools: true, enabled: true, inputPer1M: null })
    expect(model.targets.map((target) => target.upstreamModel)).toEqual(['claude-sonnet', 'fallback'])

    const toggled = await read(
      ModelResultSchema,
      await call('PATCH', `/models/${model.id}`, { enabled: false, expectedVersion: 0 })
    )
    expect(toggled.model).toMatchObject({ enabled: false, supportsTools: true })
    expect(toggled.model.targets).toHaveLength(2)

    const replaced = await read(
      ModelResultSchema,
      await call('PATCH', `/models/${model.id}`, {
        expectedVersion: 1,
        inputPer1M: 3,
        targets: [{ vendor: 'gemini', upstreamModel: 'flash' }]
      })
    )
    expect(replaced.model.inputPer1M).toBe(3)
    expect(replaced.model.targets).toMatchObject([{ vendor: 'gemini', priority: 100, accountId: null }])
    expect((await read(ModelListSchema, await call('GET', '/models'))).models).toHaveLength(1)

    expect((await call('DELETE', `/models/${model.id}`)).status).toBe(200)
    expect(models.rows.size).toBe(0)
    expect((await call('DELETE', `/models/${model.id}`)).status).toBe(404)
  })

  test.each([
    ['no targets', { modelName: 'm' }],
    ['an empty target list', { modelName: 'm', targets: [] }],
    ['the same target twice', { modelName: 'm', targets: [route.targets[0], route.targets[0]] }],
    ['a negative price', { ...route, outputPer1M: -1 }],
    ['an unknown modality', { ...route, modality: 'audio' }],
    ['a pin to no account', { modelName: 'm', targets: [{ ...route.targets[0], accountId: 'nope' }] }]
  ])('refuses %s', async (_name, body) => {
    const { call, models } = setup()
    expect((await call('POST', '/models', body)).status).toBe(400)
    expect(models.rows.size).toBe(0)
  })

  test('a pin must match the vendor, but a route outlives its pinned account', async () => {
    const { call } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    const pinned = { vendor: 'anthropic', upstreamModel: 'claude-sonnet', accountId: account.id }
    const wrong = { modelName: 'm', targets: [{ ...pinned, vendor: 'openai' }] }
    expect((await call('POST', '/models', wrong)).status).toBe(400)

    const { model } = await read(ModelResultSchema, await call('POST', '/models', { ...route, targets: [pinned] }))
    await call('DELETE', `/accounts/${account.id}`)
    expect(
      (await call('PATCH', `/models/${model.id}`, { inputPer1M: 1, targets: [pinned], expectedVersion: 0 })).status
    ).toBe(200)
  })

  test('canonicalizes modelName on POST and PATCH and returns 409 on duplicate collision', async () => {
    const { call } = setup()
    const created = await read(
      ModelResultSchema,
      await call('POST', '/models', { ...route, modelName: 'models/gemini-2.5-pro' })
    )
    expect(created.model.modelName).toBe('gemini-2.5-pro')

    // Duplicate POST with either bare or prefixed name returns 409.
    expect((await call('POST', '/models', { ...route, modelName: 'gemini-2.5-pro' })).status).toBe(409)
    expect((await call('POST', '/models', { ...route, modelName: 'models/gemini-2.5-pro' })).status).toBe(409)

    // Patching the same route to its own canonical name succeeds.
    const selfPatched = await read(
      ModelResultSchema,
      await call('PATCH', `/models/${created.model.id}`, { modelName: 'models/gemini-2.5-pro', expectedVersion: 0 })
    )
    expect(selfPatched.model.modelName).toBe('gemini-2.5-pro')

    // Patching another route to collide after canonicalization returns 409.
    const other = await read(ModelResultSchema, await call('POST', '/models', { ...route, modelName: 'claude-sonnet' }))
    const collision = { modelName: 'models/gemini-2.5-pro', expectedVersion: 0 }
    const collided = await call('PATCH', `/models/${other.model.id}`, collision)
    expect(collided.status).toBe(409)
    expect(await collided.text()).toContain('already in use')

    // Patching to a non-colliding prefixed name canonicalizes and succeeds.
    const renamed = await read(
      ModelResultSchema,
      await call('PATCH', `/models/${other.model.id}`, { modelName: 'models/gemini-2.5-flash', expectedVersion: 0 })
    )
    expect(renamed.model.modelName).toBe('gemini-2.5-flash')
  })

  test('an edit based on an outdated version is a 409 and keeps the targets', async () => {
    const { call, models } = setup()
    const { model } = await read(ModelResultSchema, await call('POST', '/models', route))
    const first = await call('PATCH', `/models/${model.id}`, { inputPer1M: 3, expectedVersion: 0 })
    expect((await first.json()).model).toMatchObject({ inputPer1M: 3, version: 1 })
    const targets = [{ vendor: 'gemini', upstreamModel: 'other' }]
    const stale = await call('PATCH', `/models/${model.id}`, { targets, expectedVersion: 0 })
    expect(stale.status).toBe(409)
    expect(await stale.text()).toContain('modified concurrently')
    expect(models.get(model.id)).toMatchObject({ inputPer1M: 3, version: 1 })
    expect(models.get(model.id).targets.map(({ upstreamModel }) => upstreamModel)).not.toContain('other')
    // Not a setting of a new route.
    expect((await call('POST', '/models', { ...route, modelName: 'n', expectedVersion: 0 })).status).toBe(400)
  })

  test('batches pin lookups via findMany and validates uniqueness via findByName without list scan', async () => {
    const { call, findAccountCalls, findManyAccountCalls, listModelCalls } = setup()
    const { account: a1 } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    const { account: a2 } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'api_key', name: 'oa', vendor: 'openai', apiKey: sk('oa', 'secret') })
    )

    findAccountCalls.length = 0
    findManyAccountCalls.length = 0
    listModelCalls.value = 0

    const response = await call('POST', '/models', {
      modelName: 'batched-model',
      targets: [
        { vendor: 'anthropic', upstreamModel: 'claude-sonnet', accountId: a1.id, priority: 10 },
        { vendor: 'openai', upstreamModel: 'gpt-5', accountId: a2.id, priority: 20 }
      ]
    })
    expect(response.status).toBe(201)
    expect(findAccountCalls).toEqual([])
    expect(findManyAccountCalls).toEqual([[a1.id, a2.id]])
    expect(listModelCalls.value).toBe(0)
  })
})

describe('an enabled image model needs a target that can make images', () => {
  const chatOnly = [
    { vendor: 'anthropic', upstreamModel: 'claude-sonnet' },
    { vendor: 'codex_cli', upstreamModel: 'gpt' }
  ]
  const image = { modelName: 'pictures', modality: 'image' }
  const openai = { vendor: 'openai', upstreamModel: 'gpt-image' }

  const expectRefused = async (response: Response) => {
    expect(response.status).toBe(400)
    const { error } = await response.json()
    expect(error.message).toContain('at least one enabled target that can generate images')
  }

  test.each([
    ['none that can', chatOnly],
    ['one that can, but is off', [...chatOnly, { ...openai, enabled: false }]]
  ])('create with %s is refused', async (_name, targets) => {
    const { call, models } = setup()
    await expectRefused(await call('POST', '/models', { ...image, targets }))
    expect(models.rows.size).toBe(0)
  })

  test.each([
    openai,
    { vendor: 'openai_compat', upstreamModel: 'flux' },
    { vendor: 'gemini', upstreamModel: 'imagen-4' },
    { vendor: 'gemini', upstreamModel: 'gemini-flash-image' }
  ])('one target of $vendor $upstreamModel is enough', async (target) => {
    const { call } = setup()
    expect((await call('POST', '/models', { ...image, targets: [...chatOnly, target] })).status).toBe(201)
  })

  test('a patch is judged by the model it results in', async () => {
    const { call, models } = setup()
    const chat = await call('POST', '/models', { modelName: 'chat', targets: chatOnly })
    const { id: chatId } = (await read(ModelResultSchema, chat)).model
    await expectRefused(await call('PATCH', `/models/${chatId}`, { modality: 'image', expectedVersion: 0 }))

    const created = await call('POST', '/models', { ...image, targets: [openai] })
    const { id } = (await read(ModelResultSchema, created)).model
    await expectRefused(await call('PATCH', `/models/${id}`, { targets: chatOnly, expectedVersion: 0 }))
    expect(models.get(id)).toMatchObject({ version: 0, targets: [openai] })
    expect(models.get(chatId)).toMatchObject({ version: 0, modality: 'chat' })

    const both = { modality: 'chat', targets: chatOnly, expectedVersion: 0 }
    expect((await call('PATCH', `/models/${id}`, both)).status).toBe(200)
  })

  test('a draft may be saved while disabled, and enabled once it is complete', async () => {
    const { call } = setup()
    const created = await call('POST', '/models', { ...image, enabled: false, targets: chatOnly })
    expect(created.status).toBe(201)
    const { id } = (await read(ModelResultSchema, created)).model
    const patch = (body: Record<string, unknown>) => call('PATCH', `/models/${id}`, body)
    expect((await patch({ inputPer1M: 1, expectedVersion: 0 })).status).toBe(200)
    await expectRefused(await patch({ enabled: true, expectedVersion: 1 }))
    expect((await patch({ enabled: true, targets: [openai], expectedVersion: 1 })).status).toBe(200)
    // It can always be turned off.
    expect((await patch({ enabled: false, targets: chatOnly, expectedVersion: 2 })).status).toBe(200)
  })
})
