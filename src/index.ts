/**
 * Server entry for dev and production.
 *
 * In dev, @hono/vite-dev-server imports this module and forwards the API
 * paths to it. In production Bun runs it and serves the default export.
 * Migrations are not run here: entrypoint.sh applies them first.
 */
import 'dotenv/config'
import { isAdminAccessConfigured } from './core/auth'
import { readMasterKey } from './core/crypto'
import { readEnv, readPort } from './core/env'
import { startQuotaCollector } from './gateway/harnesses/quota'
import { logger } from './logger'
import { createServer } from './server'

// Stops the boot when the key is missing or malformed, rather than failing
// on the first account someone adds or uses.
readMasterKey()
if (readEnv('RIALTO_MASTER_KEY') === undefined) {
  logger.warn('RIALTO_MASTER_KEY is not set; using the insecure development key')
}
if (!isAdminAccessConfigured()) {
  logger.warn(
    'Nothing can reach /api: set ACCESS_TEAM_DOMAIN and ACCESS_AUD, RIALTO_ADMIN_TOKEN, or RIALTO_TRUST_LOCAL=true'
  )
}

const app = createServer()

// The built SPA. Registered last, so it can never shadow an API route, and
// only under Bun: Vite serves the SPA in dev, and `hono/bun` cannot be
// loaded in the Node runtime Vite uses.
if (typeof Bun !== 'undefined') {
  const indexHtmlFile = Bun.file('./dist/index.html')
  if (await indexHtmlFile.exists()) {
    const { serveStatic } = await import('hono/bun')
    app.use('/*', serveStatic({ root: './dist' }))
    const indexHtml = await indexHtmlFile.text()
    app.get('/*', (c) => c.html(indexHtml))
  }
  if (import.meta.main) {
    const collector = startQuotaCollector()
    const state = { stopping: false }
    const shutdown = (): void => {
      if (state.stopping) return
      state.stopping = true
      void collector.stop().finally(() => process.exit(0))
    }
    process.once('SIGTERM', shutdown)
    process.once('SIGINT', shutdown)
  }
}

export default {
  port: readPort(),
  // Seconds, and Bun's maximum. The default of 10 cuts off models that
  // think for longer than that before their first token.
  idleTimeout: 255,
  // Bytes. Room for a few base64 images, short of exhausting memory.
  maxRequestBodySize: 64 * 1024 * 1024,
  // Bun passes its server as the second argument, which is how
  // core/local-request.ts learns the peer address.
  fetch: app.fetch
}
