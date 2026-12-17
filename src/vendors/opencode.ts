import { z } from 'zod'
import {
  OPENCODE_CONSOLE_DEFAULTS,
  OPENCODE_CONSOLE_VENDOR,
  OPENCODE_GO_DEFAULTS,
  OPENCODE_GO_VENDOR
} from '@/shared/data'
import { buildAuthedRequest, type ScrapedPriceEntry, VendorProvider } from './base'

const price = z.number().nonnegative()
const modelSchema = z.object({
  id: z.string().nonempty(),
  type: z.literal('chat'),
  limit: z.object({ context: z.number().int().positive().optional() }).optional(),
  cost: z.object({
    text: z.object({
      input: z.object({ price, cache: z.object({ read: price.optional() }).optional() }),
      output: z.object({ price })
    })
  })
})

const modelListSchema = z.object({ data: z.array(z.unknown()) })

export class OpenCodeProvider extends VendorProvider {
  protected readonly modelsEndpoint: string
  protected readonly modelsAuth = 'bearer'

  constructor(readonly vendor: typeof OPENCODE_CONSOLE_VENDOR | typeof OPENCODE_GO_VENDOR = OPENCODE_CONSOLE_VENDOR) {
    super()
    this.modelsEndpoint =
      vendor === OPENCODE_GO_VENDOR ? OPENCODE_GO_DEFAULTS.modelsEndpoint : OPENCODE_CONSOLE_DEFAULTS.modelsEndpoint
  }

  async listModels(apiKey?: string): Promise<ScrapedPriceEntry[] | { error: string }> {
    const req =
      apiKey === undefined
        ? { url: this.modelsEndpoint, headers: { Accept: 'application/json' } }
        : buildAuthedRequest(this.modelsAuth, { kind: 'api_key', key: apiKey }, this.modelsEndpoint)
    try {
      const response = await fetch(req.url, { headers: req.headers, signal: AbortSignal.timeout(10_000) })
      if (!response.ok) return { error: `OpenCode returned HTTP ${response.status}` }
      const list = modelListSchema.safeParse(await response.json())
      if (!list.success) return { error: 'OpenCode returned an unrecognised model list' }

      return list.data.data.flatMap((value) => {
        const model = modelSchema.safeParse(value)
        if (!model.success) return []
        const { id, cost, limit } = model.data
        const { input, output } = cost.text
        // Free chat models only accept requests from the OpenCode client.
        if (input.price === 0 && output.price === 0) return []
        return [
          {
            apiId: id,
            inputPer1M: input.price,
            outputPer1M: output.price,
            cachedInputPer1M: input.cache?.read === undefined ? null : input.cache.read,
            contextWindow: limit?.context === undefined ? null : limit.context,
            legacy: false
          }
        ]
      })
    } catch {
      return { error: 'Could not reach the OpenCode model list' }
    }
  }

  override async fetchLiveModels(apiKey: string): Promise<string[] | { error: string }> {
    const models = await this.listModels(apiKey)
    return Array.isArray(models) ? models.map((model) => model.apiId) : models
  }

  override async scrape(): Promise<ScrapedPriceEntry[]> {
    const models = await this.listModels()
    return Array.isArray(models) ? models : []
  }
}
