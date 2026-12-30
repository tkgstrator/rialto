/** What the router reads from and writes to a real database. */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { prismaModelRouteStore } from '@/api/admin/models'
import { compareTargets } from '@/core/target-order'
import { getPrismaClient } from '@/db/client'
import { prismaGatewayStore, type RequestLogEntry } from '@/gateway/router'
import { describePostgres } from './postgres'

describePostgres('PostgreSQL 17 gateway store', () => {
  test('a log entry saved again after its first answer was lost is one row', async () => {
    const entry: RequestLogEntry = {
      id: randomUUID(),
      vendor: 'openai',
      requestedModel: 'gpt',
      upstreamModel: 'm',
      surface: 'openai-chat',
      status: 200,
      inputTokens: 3,
      durationMs: 1
    }
    await prismaGatewayStore.saveLog(entry)
    await prismaGatewayStore.saveLog(entry)
    await prismaGatewayStore.saveLog({ ...entry, id: randomUUID() })
    expect(await getPrismaClient().requestLog.count()).toBe(2)
  })

  test('targets of equal priority are read by vendor, in the order of VENDORS', async () => {
    const target = { accountId: null, upstreamModel: 'm', priority: 100, enabled: true }
    await prismaModelRouteStore.create({
      modelName: 'gpt',
      modality: 'chat',
      supportsTools: true,
      enabled: true,
      inputPer1M: null,
      outputPer1M: null,
      targets: [
        { ...target, vendor: 'claude_cli' },
        { ...target, vendor: 'openai_compat' },
        { ...target, vendor: 'gemini' },
        { ...target, vendor: 'openai' },
        { ...target, vendor: 'anthropic' }
      ]
    })
    const route = await prismaGatewayStore.findRoute('gpt')
    if (route === null) throw new Error('no route')
    const vendors = route.targets.map(({ vendor }) => vendor)
    expect(vendors).toEqual(['anthropic', 'openai', 'gemini', 'openai_compat', 'claude_cli'])
    expect([...route.targets].sort(compareTargets).map(({ vendor }) => vendor)).toEqual(vendors)
  })
})
