import { z } from '@hono/zod-openapi'

const usageWindow = z.object({
  status: z.enum(['ok', 'rate-limited']),
  percent: z.number().int().min(0).max(100),
  resetsAt: z.iso.datetime({ offset: true })
})

export const OpenCodeGoUsageSchema = z.object({
  usage: z.object({ rolling: usageWindow, weekly: usageWindow, monthly: usageWindow })
})

export const OpenCodeGoUsageResponseSchema = z.discriminatedUnion('status', [
  OpenCodeGoUsageSchema.extend({ status: z.literal('ok') }),
  z.object({ status: z.enum(['missing_key', 'invalid_key', 'subscription_required', 'unavailable']) })
])

export type OpenCodeGoUsageResponse = z.infer<typeof OpenCodeGoUsageResponseSchema>
