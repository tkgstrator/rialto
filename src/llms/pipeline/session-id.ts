/**
 * Session-id resolution shared by the provider-send and usage-extraction
 * modules (usage rows and message-capture rows must agree on the same
 * session id for a given request).
 *
 * Order of preference:
 *   1. `thread-id` / `thread_id` header (Codex CLI)
 *   2. `x-claude-code-session-id` header
 *   3. the session id inside the request body's `metadata.user_id`
 *      (Claude Code sends it there as a JSON blob, or the legacy
 *      "<user>_session_<id>" form)
 *   4. a single random id minted once per request and reused for every
 *      recording — without this, the three resolveSessionId calls for one
 *      request (user turn, usage row, assistant turn) each got a fresh
 *      random id and scattered across three separate sessions.
 */

import { randomUUID } from 'node:crypto'
import type { TransformerContext } from '@/schemas/domain/pipeline'

// Per-request cache for the random fallback, so every recording of one
// request shares an id. Keyed on the (stable, per-request) context object;
// WeakMap lets entries GC with the request.
const randomSessionByContext = new WeakMap<object, string>()

// Pull the Claude Code session id out of the request body's
// `metadata.user_id`. Real Claude Code sends it as a JSON string
// `{ device_id, account_uuid, session_id }`; older traffic used the
// "<user>_session_<id>" shape. Returns undefined when neither is present.
function sessionFromUserId(userId: string): string | undefined {
  const parts = userId.split('_session_')
  if (parts.length > 1 && parts[1].length > 0) return parts[1]
  if (!userId.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(userId)
    const sid = parsed !== null && typeof parsed === 'object' ? Reflect.get(parsed, 'session_id') : undefined
    return typeof sid === 'string' && sid.length > 0 ? sid : undefined
  } catch {
    // user_id is not JSON — fall through to the remaining body signals.
    return undefined
  }
}

function sessionFromBody(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const metadata = Reflect.get(body, 'metadata')
  const userId = metadata !== null && typeof metadata === 'object' ? Reflect.get(metadata, 'user_id') : undefined
  if (typeof userId === 'string' && userId.length > 0) {
    const fromUser = sessionFromUserId(userId)
    if (fromUser !== undefined) return fromUser
  }
  const cacheKey = Reflect.get(body, 'prompt_cache_key')
  return typeof cacheKey === 'string' && cacheKey.length > 0 ? cacheKey : undefined
}

/**
 * The session id the request carries on its own — headers first, then
 * the body — or undefined when it carries none.
 *
 * Split out of `resolveSessionId` because the /v1 route layer asks the
 * same question before any TransformerContext exists — it needs the
 * carried id on its own, without the random per-context fallback, which
 * would answer a different string on every call.
 */
export function sessionIdFromRequest(headers: Record<string, string> | undefined, body: unknown): string | undefined {
  const h = headers !== undefined ? headers : {}
  // Codex CLI 0.158 spells it `thread-id`; earlier releases, and the Codex
  // MCP server's in-process requests, `thread_id`.
  const headerId = [
    h['thread-id'],
    h.thread_id,
    h['session-id'],
    h.session_id,
    h['x-session-id'],
    h['x-claude-code-session-id']
  ].find((value) => typeof value === 'string' && value.length > 0)
  if (headerId) return headerId
  return sessionFromBody(body)
}

export function resolveSessionId(context: TransformerContext): string {
  const carried = sessionIdFromRequest(context.req?.headers, context.req?.body)
  if (carried) return carried
  const cached = randomSessionByContext.get(context)
  if (cached) return cached
  const fresh = randomUUID()
  randomSessionByContext.set(context, fresh)
  return fresh
}
