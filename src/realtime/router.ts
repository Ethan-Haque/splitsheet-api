import { randomUUID } from 'node:crypto'
import { Router, type Response } from 'express'
import { and, eq, inArray } from 'drizzle-orm'
import { currentUser } from '../auth/middleware.js'
import { db } from '../db/index.js'
import { tripMembers } from '../db/schema.js'
import {
  addConnection,
  isLatestConnection,
  removeConnection,
  writeEvent,
  type Connection,
} from './registry.js'
import { clearClientPresence, tripViewers, tripsWithViewers } from './presence.js'

/** Keepalives defeat proxy idle timeouts (SSE comments, invisible to clients). */
const PING_INTERVAL_MS = 25_000

export const eventsRouter: Router = Router()

/**
 * Presence is only ever pushed on change, so without this a fresh connection
 * would not learn who is already viewing until the next mutation — up to a
 * full heartbeat of showing nobody. Viewers are read after the membership
 * query resolves, so a presence report racing this connect is either already
 * included here or arrives as its own later event on the same stream.
 */
async function sendInitialPresence(res: Response, userId: string): Promise<void> {
  const active = tripsWithViewers()
  if (active.length === 0) return
  const rows = await db
    .select({ tripId: tripMembers.tripId })
    .from(tripMembers)
    .where(and(eq(tripMembers.userId, userId), inArray(tripMembers.tripId, active)))
  for (const { tripId } of rows) {
    if (res.writableEnded) return
    writeEvent(res, { type: 'presence', tripId, viewers: tripViewers(tripId) })
  }
}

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
  // Best-effort, like every other broadcast: a failed snapshot must not break
  // the stream, and the client's next heartbeat heals the gap regardless.
  void sendInitialPresence(res, user.id).catch((err: unknown) => {
    req.log.error({ err }, 'Failed to send initial presence')
  })

  const ping = setInterval(() => res.write(': ping\n\n'), PING_INTERVAL_MS)
  ping.unref()

  req.on('close', () => {
    clearInterval(ping)
    // A reconnecting tab reuses its clientId and re-asserts presence before the
    // old socket's close lands; clearing on a superseded connection would
    // delete the entry that reconnect just re-created.
    const wasLatest = isLatestConnection(conn)
    removeConnection(conn)
    if (wasLatest) clearClientPresence(clientId)
  })
})
