/**
 * Handing one vendor's web search over to another's.
 *
 * Every vendor has a search of its own, but what a client may ask of it
 * differs. A setting is translated when the other side has the same one, and
 * otherwise refused: a client that limited the search to its own domains must
 * not be answered from the whole web instead.
 */
import type { CanonicalTool } from '@/core/ir'
import type { Vendor } from '@/generated/prisma/client'

type ProviderTool = Extract<CanonicalTool, { type: 'provider' }>
type SearchTool = ProviderTool & {
  id: `anthropic.web_search_${string}` | `openai.web_search${string}` | `google.google_search${string}`
}
type Settings = Record<string, unknown>

export const isWebSearch = (tool: CanonicalTool): tool is SearchTool =>
  tool.type === 'provider' && /^(anthropic\.web_search_\d+|openai\.web_search|google\.google_search)/.test(tool.id)

const isRecord = (value: unknown): value is Settings =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Settings that only spell out what every vendor's search does by itself.
const HARMLESS: Partial<Record<string, string>> = {
  allowedCallers: '["direct"]',
  deferLoading: 'false',
  externalWebAccess: 'true',
  searchContentTypes: '["text"]',
  searchTypes: '{"webSearch":{}}'
}

const isAsked = (name: string, value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  !(Array.isArray(value) && value.length === 0) &&
  HARMLESS[name] !== JSON.stringify(value)

const withoutNulls = (value: unknown): unknown =>
  isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([, inner]) => inner !== null)) : value

/** What the client asked for. OpenAI keeps its domains one level down. */
const settingsOf = ({ args }: ProviderTool): Settings => {
  const { filters, ...rest } = args
  const flat = isRecord(filters) ? { ...rest, ...filters } : { ...rest, filters }
  return Object.fromEntries(Object.entries(flat).filter(([name, value]) => isAsked(name, value)))
}

// Anthropic also takes paths and wildcards.
const isBareDomain = (domain: unknown): boolean => typeof domain === 'string' && !/[/*]/.test(domain)
const areBareDomains = (domains: unknown): boolean => Array.isArray(domains) && domains.every(isBareDomain)

interface Search {
  canHonor: (name: string, settings: Settings) => boolean
  toTool: (settings: Settings) => ProviderTool
}

const SEARCHES: Partial<Record<Vendor, Search>> = {
  anthropic: {
    canHonor: (name, settings) => {
      if (name === 'userLocation' || name === 'maxUses' || name === 'allowedDomains') return true
      // Anthropic takes one of the two lists, not both.
      return name === 'blockedDomains' && settings.allowedDomains === undefined
    },
    toTool: ({ userLocation, ...settings }) => ({
      type: 'provider',
      id: 'anthropic.web_search_20250305',
      name: 'web_search',
      args: { ...settings, ...(userLocation === undefined ? {} : { userLocation: withoutNulls(userLocation) }) }
    })
  },
  openai: {
    canHonor: (name, settings) => {
      if (name === 'userLocation') return true
      if (name === 'maxUses') return typeof settings.maxUses === 'number'
      return (name === 'allowedDomains' || name === 'blockedDomains') && areBareDomains(settings[name])
    },
    // maxUses is a setting of the request there, see maxSearchesOf.
    toTool: ({ userLocation, maxUses: _maxUses, ...filters }) => ({
      type: 'provider',
      id: 'openai.web_search',
      name: 'web_search',
      args: {
        ...(Object.keys(filters).length === 0 ? {} : { filters }),
        ...(userLocation === undefined ? {} : { userLocation: withoutNulls(userLocation) })
      }
    })
  },
  gemini: {
    canHonor: () => false,
    toTool: () => ({ type: 'provider', id: 'google.google_search', name: 'google_search', args: {} })
  }
}

/** Why `vendor` cannot search the way the client asked; null when it can. */
export const searchRefusal = (tool: ProviderTool, vendor: Vendor): string | null => {
  const search = SEARCHES[vendor]
  if (search === undefined) return `Web search is not supported by ${vendor}.`
  const settings = settingsOf(tool)
  const refused = Object.keys(settings).filter((name) => !search.canHonor(name, settings))
  if (refused.length === 0) return null
  return `Web search settings not supported by ${vendor}: ${refused.join(', ')}. Remove them, or use a model served by the tool's native provider.`
}

/** The same search as `vendor` offers it, or null when it has none. */
export const searchToolFor = (tool: ProviderTool, vendor: Vendor): ProviderTool | null => {
  const search = SEARCHES[vendor]
  return search === undefined ? null : search.toTool(settingsOf(tool))
}

/** The strictest limit on searches: that of the request, or one of a tool's own. */
export const maxSearchesOf = (tools: CanonicalTool[] | undefined, ofRequest?: number): number | undefined => {
  const searches = tools === undefined ? [] : tools.filter(isWebSearch)
  const limits = [ofRequest, ...searches.map(({ args }) => args.maxUses)].filter((limit) => typeof limit === 'number')
  return limits.length === 0 ? undefined : Math.min(...limits)
}

/** The search, limited by the request's `max_tool_calls` as well. */
export const withMaxSearches = (tool: SearchTool, ofRequest: number | undefined): SearchTool =>
  ofRequest === undefined ? tool : { ...tool, args: { ...tool.args, maxUses: maxSearchesOf([tool], ofRequest) } }
