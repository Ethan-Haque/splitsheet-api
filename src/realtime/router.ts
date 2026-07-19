import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import { currentUser } from '../auth/middleware.js'
import { addConnection, removeConnection, writeEvent, type Connection } from './registry.js'
import { clearClientPresence } from './presence.js'

/** Keepalives defeat proxy idle timeouts (SSE comments, invisible to clients). */
const PING_INTERVAL_MS = 25_000

export const eventsRouter: Router = Router()

/**
 * The realtime stream: one user-scoped SSE connection per tab, carrying
 * events for every trip the user belongs to. Auth (requireUser) runs before
 * this handler, so failures are plain JSON errors, never a broken stream.
 */
eventsRouter.get('/', (req, res) => {
  const user = currentUser(req)
  const requested = req.query.clientId
  const clientId =
    typeof requested === 'string' && requested.length > 0 && requested.length <= 100
      ? requested
      : randomUUID()

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    // no-transform keeps intermediaries from buffering or compressing the
    // stream; X-Accel-Buffering covers proxies that ignore it.
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders()

  const conn: Connection = { clientId, userId: user.id, res }
  addConnection(conn)
  writeEvent(res, { type: 'hello', clientId })

  const ping = setInterval(() => res.write(': ping\n\n'), PING_INTERVAL_MS)
  ping.unref()

  req.on('close', () => {
    clearInterval(ping)
    removeConnection(conn)
    clearClientPresence(clientId)
  })
})
