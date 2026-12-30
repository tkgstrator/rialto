/**
 * The order in which a route's targets are tried, and in which the admin API
 * lists them. Shared, so that what an operator sees is what happens.
 */
import type { ModelRouteTarget, Prisma } from '@/generated/prisma/client'
import { VENDORS } from './vendors'

export const TARGET_ORDER_BY = [
  { priority: 'asc' },
  { vendor: 'asc' },
  { upstreamModel: 'asc' }
] satisfies Prisma.ModelRouteTargetOrderByWithRelationInput[]

type Ordered = Pick<ModelRouteTarget, 'priority' | 'vendor' | 'upstreamModel'>

const compareText = (a: string, b: string): number => {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * The query's order, but independent of the database: how Postgres compares
 * text depends on its collation. VENDORS is in the order of the enum, which
 * is how Postgres sorts one.
 */
export const compareTargets = (a: Ordered, b: Ordered): number => {
  if (a.priority !== b.priority) return a.priority - b.priority
  if (a.vendor !== b.vendor) return VENDORS.indexOf(a.vendor) - VENDORS.indexOf(b.vendor)
  return compareText(a.upstreamModel, b.upstreamModel)
}
