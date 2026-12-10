import { buildApp } from './app.js'
import { sweepExpiredEmailTokens } from './auth/email-tokens.js'
import { startSessionSweep } from './auth/sessions.js'
import { config } from './config.js'
import { pool } from './db/index.js'
import { runMigrations } from './db/migrate.js'
import { logger } from './middleware/logging.js'
import { closeAllConnections } from './realtime/registry.js'

try {
  await runMigrations()
} catch (err) {
  // Fail the deploy loudly rather than serving requests against a stale schema.
  logger.error({ err }, 'Database migration failed')
  process.exit(1)
}

const app = buildApp()

startSessionSweep({ email_tokens: sweepExpiredEmailTokens })

const server = app.listen(config.port, () => {
  logger.info({ port: config.port }, 'SplitSheet API listening')
})

/** How long to wait for in-flight requests before exiting anyway. */
const SHUTDOWN_GRACE_MS = 10_000

let shuttingDown = false

/**
 * Container stops and redeploys arrive as SIGTERM. Drain rather than drop:
 * stop accepting, end the SSE streams (they never complete on their own, so
 * `server.close()` would otherwise wait forever), let in-flight requests
 * finish, then release the pool.
 */
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true

  const streams = closeAllConnections()
  logger.info({ signal, streams }, 'Shutting down')

  // Last resort: a wedged request must not keep the container alive forever.
  const force = setTimeout(() => {
    logger.error({ signal }, 'Shutdown timed out, exiting')
    process.exit(1)
  }, SHUTDOWN_GRACE_MS)
  force.unref()

  try {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
    await pool.end()
    logger.info('Shutdown complete')
    process.exit(0)
  } catch (err) {
    logger.error({ err }, 'Shutdown failed')
    process.exit(1)
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal))
}
