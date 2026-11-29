/**
 * Server calls the add-provider flow makes.
 *
 * Order matters in one place: the Provider row must exist BEFORE the OAuth
 * exchange completes. Connecting an account attaches it to whichever
 * subscription provider matches the vendor's base URL, and refuses the
 * connection when none does — so signing in first and creating the
 * provider afterwards leaves the account nowhere to go.
 */
import type { TFunction } from 'i18next'
import { api } from '@/lib/api'
import type { CodexDevicePollResponse, CodexDeviceStartResponse } from '@/schemas/api/oauth'
import type { CustomProviderCreateResponse } from '@/schemas/api/providers'
import { isOpenAIImageModel } from '@/shared/data/openai-images'
import { subscriptionKindOfBaseUrl } from '@/shared/subscription-kind'
import type { OAuthKind } from './ConnectAuthStep'
import type { CustomDraft } from './custom-form'
import type { CatalogEntry, OAuthInitiateResponse, OAuthSubmitResponse, Provider } from './types'

/**
 * Which token exchange the server can run for a vendor.
 *
 * Mirrors `providersForKind` in subscription-account-sync/persist.ts: the
 * match is on the base URL, not the provider name, so a self-hosted proxy
 * pointed at the vendor still resolves. Null means this build has no
 * exchange for the vendor and only the credential import can work.
 */
export function oauthKindOf(entry: CatalogEntry): OAuthKind | null {
  if (entry.authMode !== 'subscription') return null
  return subscriptionKindOfBaseUrl(entry.apiBaseUrl)
}

/**
 * A fresh Provider row seeded from the catalog.
 *
 * Subscription vendors get every model the vendor offers, all switched
 * off: which of them the plan serves is the operator's call, made in the
 * next step — nothing here knows what the next release will be. api_key vendors get the offered models
 * switched on for the operator to trim in that same step. Lands disabled:
 * the vendor must not be called before the credential is in place.
 */
export function providerFromCatalog(entry: CatalogEntry): Provider {
  const offered = entry.models.filter((m) => !m.deprecated && !m.legacy).map((m) => m.name)
  if (entry.authMode === 'subscription') {
    return {
      name: entry.name,
      api_base_url: entry.apiBaseUrl,
      api_key: null,
      auth_mode: entry.authMode,
      enabled: false,
      models: offered,
      ...(offered.length > 0 ? { transformer: { _disabledModels: offered } } : {})
    }
  }
  const disabled = entry.vendor === 'openai' ? offered.filter(isOpenAIImageModel) : []
  return {
    name: entry.name,
    api_base_url: entry.apiBaseUrl,
    api_key: null,
    auth_mode: entry.authMode,
    enabled: false,
    models: offered,
    ...(disabled.length > 0 ? { transformer: { _disabledModels: disabled } } : {})
  }
}

/** Create the row if the vendor has not been added yet. Idempotent — POST upserts. */
export async function ensureProvider(entry: CatalogEntry): Promise<void> {
  if (entry.enabled) return
  await api.post('/providers', providerFromCatalog(entry))
}

// `t` comes in as a parameter, not from useTranslation(), so this module stays
// free of React the way form-logic.ts does.
/** Open the vendor's consent page in a new tab. Returns the flow's state token. */
export async function startOAuth(kind: OAuthKind, t: TFunction, targetAccountId?: string): Promise<string> {
  const res = await api.post<OAuthInitiateResponse>(`/oauth/initiate/${kind}`, { targetAccountId })
  if (!res.success || res.authorizeUrl === undefined) {
    throw new Error(res.error === undefined ? t('providers.connect.errorStartOauth') : res.error)
  }
  window.open(res.authorizeUrl, '_blank', 'noopener,noreferrer')
  return res.state === undefined ? '' : res.state
}

/** Relay a redirect URL the browser could not deliver to the loopback callback. */
export async function submitManualCallback(url: string, t: TFunction, state?: string): Promise<void> {
  const res = await api.post<OAuthSubmitResponse>('/oauth/manual-callback', {
    url: url.trim(),
    state,
    expectedState: state
  })
  if (!res.success) throw new Error(res.error === undefined ? t('providers.connect.errorRedirect') : res.error)
}

/**
 * Ask the server for a Codex device code. Codex has no browser sign-in in
 * this UI (see device-code.ts) — this is the only way in for the OAuth
 * choice card. A hard upstream failure throws (api.post rejects on a
 * non-2xx status), so the caller's `guard` surfaces it the same way every
 * other connect action does.
 */
export async function startCodexDevice(targetAccountId?: string): Promise<CodexDeviceStartResponse> {
  return api.post<CodexDeviceStartResponse>('/oauth/device/start', { targetAccountId })
}

/**
 * One poll of an outstanding device-code flow. `pending` / `connected` /
 * `expired` are ordinary results; a hard failure still throws, same as
 * every other connect action.
 */
export async function pollCodexDevice(flowId: string): Promise<CodexDevicePollResponse> {
  return api.post<CodexDevicePollResponse>('/oauth/device/poll', { flowId })
}

/** undefined signals "not valid JSON" — JSON.parse never returns it for a well-formed document. */
async function parseJsonFile(file: File): Promise<unknown> {
  try {
    return JSON.parse(await file.text())
  } catch {
    return undefined
  }
}

export async function importCredentials(
  kind: OAuthKind,
  file: File,
  t: TFunction,
  targetAccountId?: string,
  /** Standard / Enterprise Gemini seats only: the Cloud project to bill. */
  projectId?: string
): Promise<void> {
  const parsed = await parseJsonFile(file)
  if (parsed === undefined) throw new Error(t('providers.connect.errorNotJson', { name: file.name }))
  const res = await api.post<OAuthSubmitResponse>('/oauth/import-credentials', {
    provider: kind,
    credentials: parsed,
    targetAccountId,
    ...(projectId === undefined || projectId.trim() === '' ? {} : { projectId: projectId.trim() })
  })
  if (!res.success) throw new Error(res.error === undefined ? t('providers.connect.errorCredentials') : res.error)
}

/** Add the key as its own provider connection. */
export async function saveNewApiKey(
  entry: CatalogEntry,
  apiKey: string
): Promise<{ provider: Provider; warnings?: string[] }> {
  return api.post<{ provider: Provider; warnings?: string[] }>('/providers/api-keys', {
    ...providerFromCatalog(entry),
    display_name: entry.displayName,
    api_key: apiKey.trim(),
    enabled: true
  })
}

/** Finish the flow: the provider has a credential, so it may take traffic. */
export async function enableProvider(provider: Provider): Promise<void> {
  await api.post('/providers', { ...provider, enabled: true })
}

/**
 * Create the Custom provider. One call does the three things only the server
 * can: derive the stored endpoint from the typed Base URL, ask that endpoint
 * for its model list with the key, and write the row switched off. The model
 * lookup failing is a normal answer (`models.status === 'unavailable'`), not
 * a thrown error, so the caller can hand over to manual entry.
 */
export async function createCustomProvider(draft: CustomDraft): Promise<CustomProviderCreateResponse> {
  return api.post<CustomProviderCreateResponse>('/providers/custom', {
    name: draft.name.trim(),
    base_url: draft.baseUrl.trim(),
    api_key: draft.apiKey.trim(),
    api_style: draft.style
  })
}

/**
 * Add one hand-typed model to a provider. The upsert reconciles the model
 * list against the payload, so the whole list travels with it; the new ID is
 * left out of `_disabledModels`, which is how a row is switched on. It is
 * on because the operator typed it deliberately, unlike a looked-up list
 * where nothing is known to be wanted.
 */
export async function addModelById(provider: Provider, model: string): Promise<void> {
  await api.post('/providers', { ...provider, models: [...provider.models, model.trim()] })
}
