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
import { pendingWrites } from './core/pending-writes'
import { disconnectPrisma } from './db/client'
import { readRetentionConfig, startRetentionPruner } from './db/retention'
import { startQuotaCollector, stopHarnessProcesses } from './gateway/harnesses'
import { flushLogs, logger } from './logger'
import { createServer, mountSpaFallback } from './server'
import { createRequestGate, createShutdown, readDrainMs } from './shutdown'

// Stops the boot when the key or retention configuration is missing or
// malformed, rather than failing later on the first account or prune cycle.
readMasterKey()
readRetentionConfig()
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
    mountSpaFallback(app, indexHtml)
  }
}

const gate = createRequestGate(app.fetch)

const options = {
  port: readPort(),
  // Seconds, and Bun's maximum. The default of 10 cuts off models that
  // think for longer than that before their first token.
  idleTimeout: 255,
  // Bytes. Room for a few base64 images, short of exhausting memory.
  maxRequestBodySize: 64 * 1024 * 1024,
  // Bun passes its server as the second argument, which is how
  // core/local-request.ts learns the peer address.
  fetch: gate.fetch
}

const serve = () => {
  const drainMs = readDrainMs()
  const server = Bun.serve(options)
  logger.info({ port: server.port }, 'listening')
  const shutdown = createShutdown({
    server,
    gate,
    background: [startQuotaCollector(), startRetentionPruner()],
    stopChildren: stopHarnessProcesses,
    writes: pendingWrites,
    disconnect: disconnectPrisma,
    flushLogs,
    exit: (code) => process.exit(code),
    drainMs
  })
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  return server
}

// Started here rather than by Bun, which would serve a default export with a
// `fetch` by itself but keep the server, and with it the way to stop it. Bun
// leaves an export that is a running server alone.
export default typeof Bun !== 'undefined' && import.meta.main ? serve() : options
