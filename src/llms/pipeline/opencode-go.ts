import { createHash, randomUUID } from 'node:crypto'
import { APP_VERSION } from '../../version'

/** Only attach session metadata to OpenCode's Go inference endpoint. */
export function openCodeGoHeaders(
  url: URL | string,
  sessionId?: () => string,
  accessTokenId?: string
): Record<string, string> {
  const target = typeof url === 'string' ? URL.parse(url) : url
  if (
    target === null ||
    target.origin !== 'https://opencode.ai' ||
    !target.pathname.startsWith('/inference/go/openai/v1/')
  )
    return {}

  // Keep prompt-cache affinity without forwarding the Rialto token ID
  // or letting two tokens with equal client session IDs share a session.
  const session = createHash('sha256')
    .update(JSON.stringify([accessTokenId, sessionId === undefined ? randomUUID() : sessionId()]))
    .digest('hex')
    .slice(0, 32)
  return { 'x-opencode-session': `ses_${session}`, 'user-agent': `Rialto/${APP_VERSION}` }
}
