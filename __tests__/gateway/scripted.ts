/** Gateways whose accounts answer from a script instead of a vendor. */
import { type CanonicalStreamEvent, type CanonicalUsage, GatewayError } from '@/core/ir'
import type { ChatExecutor } from '@/gateway/sdk'
import type { Vendor } from '@/generated/prisma/client'
import { account, createGateway, route } from './helpers'

export const CHAT = { model: 'gpt', messages: [{ role: 'user', content: 'Hi' }] }
export const TOOLS = [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }]

export const USAGE: CanonicalUsage = {
  inputTokens: 3,
  outputTokens: 2,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0
}
export const FINISH: CanonicalStreamEvent = {
  type: 'finish',
  finishReason: { unified: 'stop', raw: undefined },
  usage: USAGE
}
export const text = (delta: string): CanonicalStreamEvent => ({ type: 'text-delta', id: 't', delta })
export const failed = (code: 'upstream_rate_limited' | 'upstream_error'): CanonicalStreamEvent => ({
  type: 'error',
  error: new GatewayError(code, 'Failed')
})

export const scripted =
  (scripts: Record<string, CanonicalStreamEvent[]>, seen: string[] = []): ChatExecutor =>
  async ({ account: { id } }) => {
    seen.push(id)
    return (async function* () {
      yield* scripts[id]
    })()
  }

export const setupScripted = (scripts: Record<string, CanonicalStreamEvent[]>, vendor: Vendor = 'openai') => {
  const seen: string[] = []
  const executor = scripted(scripts, seen)
  const gateway = createGateway({
    accounts: Object.keys(scripts).map((id, priority) => account(id, vendor, { priority })),
    routes: [route('gpt', [{ vendor, upstreamModel: 'm' }])],
    deps: { chatExecutor: executor, cliExecutor: executor }
  })
  return { ...gateway, seen }
}
