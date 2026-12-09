/**
 * GET /v1beta/models and GET /v1beta/models/:model — Gemini-native
 * ListModels / GetModel.
 *
 * `@google/genai`'s `models.list` / `models.get` (and anything built on
 * them, e.g. a relay that offers only the models a key can actually
 * call) read this before generating. Without it a Gemini client pointed
 * at Rialto had a generation surface and no menu: the list fell through
 * to the SPA, which an SDK reports as a parse failure.
 *
 * What is listed is what the Gemini surface could dispatch for the
 * caller's token at this moment — the same `tokenModelChoices` the
 * OpenAI-compat `/v1/models` reads (enabled, credentialed, plan, policy,
 * provider priority), narrowed to the `gemini-generate` surface: its
 * denied targets apply and image-only models are left out, because this
 * surface serves completions only. The name is always the bare model id,
 * which is exactly what the generation path resolves.
 *
 * The scope gate exempts catalog reads (a scoped token may read a menu),
 * so the token's surface pin is honoured here by filtering instead: a
 * token not scoped to the Gemini surface sees an empty list. GetModel
 * sits under the surface's own glob and is gated by the scope check
 * directly.
 *
 * A model the token may not call answers NOT_FOUND, the same as one that
 * does not exist, so the endpoint cannot be used to probe what else the
 * operator has configured.
 */

import { type Context, Hono } from 'hono'
import { z } from 'zod'
import '../context'
import { getPrismaClient } from '../../db/client'
import type { SurfaceId } from '../../llms/inbound/surfaces'
import { tokenModelChoices } from '../../services/token-model-catalog'

export const geminiModelsRoute = new Hono()

const SURFACE: SurfaceId = 'gemini-generate'

// Google's documented ListModels bounds: 50 when unset, at most 1000.
const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 1000

// Google's real entries list more methods (countTokens, caching, batch);
// Rialto mounts only the two generation actions, and the streaming one is
// implied by `generateContent` in Google's own listing, so this is the
// whole truthful answer.
const SUPPORTED_GENERATION_METHODS = ['generateContent']

type GoogleStatus = 'INVALID_ARGUMENT' | 'NOT_FOUND'

function googleError(c: Context, code: 400 | 404, status: GoogleStatus, message: string): Response {
  return c.json({ error: { code, message, status } }, code)
}

// The page token is opaque to the client: the last model id of the page
// it continues from, base64url-encoded. Keyset rather than an offset, so
// a model enabled between two pages shifts nothing already returned.
const PageTokenSchema = z.string().regex(/^[A-Za-z0-9_-]+$/)
const PageSizeSchema = z
  .string()
  .regex(/^\d+$/)
  .transform((raw) => Number(raw))

const encodePageToken = (afterId: string): string => Buffer.from(afterId, 'utf8').toString('base64url')

function decodePageToken(raw: string): string | null {
  if (!PageTokenSchema.safeParse(raw).success) return null
  const decoded = Buffer.from(raw, 'base64url').toString('utf8')
  // Round-trip check: Buffer decodes garbage leniently, so a token that
  // does not re-encode to itself was not one this route issued.
  return decoded.length > 0 && encodePageToken(decoded) === raw ? decoded : null
}

interface GeminiModelEntry {
  name: string
  baseModelId: string
  displayName: string
  inputTokenLimit?: number
  supportedGenerationMethods: string[]
}

/**
 * The bare ids the Gemini surface can dispatch for this caller, with the
 * provider each one resolves to, sorted so pages are stable.
 */
async function visibleModels(c: Context): Promise<Array<{ model: string; provider: string }>> {
  const token = c.get('accessToken')
  // Pinned to other surfaces: nothing is callable here, so nothing is listed.
  if (token !== undefined && token.surfaces.length > 0 && !token.surfaces.includes(SURFACE)) return []
  const choices = await tokenModelChoices({
    surfaces: [SURFACE],
    plan: token === undefined ? null : token.plan,
    policy: token === undefined ? undefined : token.policy
  })
  return choices
    .flatMap(({ model, chosen }) => (chosen === null ? [] : [{ model, provider: chosen }]))
    .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
}

async function toEntries(models: Array<{ model: string; provider: string }>): Promise<GeminiModelEntry[]> {
  if (models.length === 0) return []
  const rows = await getPrismaClient().model.findMany({
    where: { OR: models.map((m) => ({ name: m.model, provider: { name: m.provider } })) },
    select: { name: true, contextWindow: true, provider: { select: { name: true } } }
  })
  const windows = new Map(rows.map((row) => [`${row.provider.name}||${row.name}`, row.contextWindow]))
  return models.map(({ model, provider }) => {
    const window = windows.get(`${provider}||${model}`)
    return {
      name: `models/${model}`,
      baseModelId: model,
      displayName: model,
      // Left out when unknown rather than invented: a client sizing a
      // prompt against a made-up limit is worse off than one that has none.
      ...(typeof window === 'number' ? { inputTokenLimit: window } : {}),
      supportedGenerationMethods: SUPPORTED_GENERATION_METHODS
    }
  })
}

geminiModelsRoute.get('/v1beta/models', async (c) => {
  const rawSize = c.req.query('pageSize')
  const size = rawSize === undefined || rawSize === '' ? undefined : PageSizeSchema.safeParse(rawSize)
  if (size !== undefined && !size.success) {
    return googleError(c, 400, 'INVALID_ARGUMENT', 'pageSize must be a non-negative integer.')
  }
  // 0 is "server default" in Google's API, not "an empty page".
  const pageSize = size === undefined || size.data === 0 ? DEFAULT_PAGE_SIZE : Math.min(size.data, MAX_PAGE_SIZE)

  const rawToken = c.req.query('pageToken')
  const after = rawToken === undefined || rawToken === '' ? undefined : decodePageToken(rawToken)
  if (after === null) return googleError(c, 400, 'INVALID_ARGUMENT', 'pageToken is not valid.')

  const all = await visibleModels(c)
  const remaining = after === undefined ? all : all.filter((m) => m.model > after)
  const page = remaining.slice(0, pageSize)
  const more = remaining.length > page.length
  return c.json({
    models: await toEntries(page),
    ...(more ? { nextPageToken: encodePageToken(page[page.length - 1].model) } : {})
  })
})

// GetModel. Registered as GET only, so it never competes with the
// surface's POST `:modelAndAction` mount.
geminiModelsRoute.get('/v1beta/models/:model', async (c) => {
  const id = c.req.param('model')
  const match = (await visibleModels(c)).find((m) => m.model === id)
  if (match === undefined) return googleError(c, 404, 'NOT_FOUND', `Model models/${id} is not found.`)
  const [entry] = await toEntries([match])
  return c.json(entry)
})
