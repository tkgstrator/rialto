/**
 * The Gemini Code Assist subscription transformer.
 *
 * Google AI Pro / Ultra is reached through the Code Assist backend
 * (`cloudcode-pa.googleapis.com/v1internal`), which is what the gemini CLI
 * talks to. Unlike Claude and Codex there is no passthrough or near-
 * passthrough here: the backend takes a Gemini `generateContent` request
 * wrapped with the account's Cloud project, so this transformer converts
 * the unified body itself and is the whole chain (the chain map gives it no
 * endpoint step).
 *
 * Deliberately the OFFICIAL client's wire shape — project wrapper, the CLI's
 * user-agent, no `recordCodeAssistMetrics` — because that is what the
 * backend's terms are written around.
 */

import { HTTPException } from 'hono/http-exception'
import type { RuntimeProvider, TransformerContext, TransformerHookResult, UnifiedChatRequest } from '@/schemas/domain'
import { CODE_ASSIST_BASE_URL, CODE_ASSIST_USER_AGENT } from '../../../services/code-assist/client'
import { getSubAccountProject } from '../../../services/subscription-account-sync-service'
import { buildRequestBody } from '../../utils/gemini-conversion'
import { OAuthTransformer } from '../oauth-base'

export class GeminiCodeAssistOauthTransformer extends OAuthTransformer {
  readonly name = 'gemini-code-assist-oauth'

  // The project resolved for an attempt, keyed by its context so the
  // response-side hooks could reach it without a second DB read.
  private readonly projectByContext = new WeakMap<TransformerContext, string>()

  async transformRequestIn(
    request: UnifiedChatRequest,
    provider: RuntimeProvider,
    context: TransformerContext
  ): Promise<TransformerHookResult> {
    // The account picker needs the model: Gemini meters its quota per model,
    // so the picker skips an account whose window for this model is spent.
    const sessionId = context?.req?.accountSessionKey
    const { token } = await this.resolveSubscriptionAuth(provider, sessionId, 'gemini', request, context)
    const subAccountId = context?.req?.subAccountId
    const project = await this.projectFor(subAccountId, provider)
    if (project === null) {
      throw new HTTPException(502, {
        message:
          'This Google account has no Cloud project on the Code Assist backend, so there is nothing to send the request to. Reconnect the account, or enter the project id on the provider.'
      })
    }
    this.projectByContext.set(context, project)

    const stream = request.stream === true
    const model = request.model
    const url = stream
      ? `${CODE_ASSIST_BASE_URL}:streamGenerateContent?alt=sse`
      : `${CODE_ASSIST_BASE_URL}:generateContent`

    return {
      body: {
        model,
        project,
        user_prompt_id: context?.req?.reqId === undefined ? crypto.randomUUID() : context.req.reqId,
        request: buildRequestBody(request)
      },
      config: {
        outboundModel: model,
        url,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: stream ? 'text/event-stream' : 'application/json',
          'user-agent': CODE_ASSIST_USER_AGENT
        }
      }
    }
  }

  /**
   * The project this attempt may use: the one stored on the account, or —
   * for a Standard / Enterprise seat, which Google never provisions — the
   * one the provider was set up with.
   */
  private async projectFor(subAccountId: string | undefined, provider: RuntimeProvider): Promise<string | null> {
    const stored = subAccountId === undefined ? null : await getSubAccountProject(subAccountId)
    if (stored !== null) return stored
    const own = provider.project_id
    return typeof own === 'string' && own.length > 0 ? own : null
  }

  // The backend streams plain SSE for `streamGenerateContent?alt=sse`, but
  // answers JSON for the non-stream call. Both arrive as Gemini wire bodies
  // and are turned back into the caller's surface by the pipeline; nothing
  // to re-tag here.
}
