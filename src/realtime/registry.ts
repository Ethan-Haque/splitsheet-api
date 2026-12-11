import type { Request, Response } from 'express'
import { and, eq, isNotNull } from 'drizzle-orm'
import { db } from '../db/index.js'
import { tripMembers } from '../db/schema.js'
import { logger } from '../middleware/logging.js'
import type { ServerEvent } from './events.js'

/**
 * In-memory registry of open SSE connections. Presence and fan-out state is
 * ephemeral and process-local: this assumes a single backend instance (which
 * is how the app deploys today). Running multiple instances would need a
 * shared fan-out layer (Postgres LISTEN/NOTIFY or Redis pub/sub) instead.
 */

export type Connection = {
  clientId: string
  userId: string
  res: Response
}

const connectionsByUser = new Map<string, Set<Connection>>()
/**
 * The newest connection opened for each clientId. A reconnecting tab reuses its
 * clientId, so the old socket's close can land after the new one has already
 * re-asserted presence; comparing against the newest tells a dead tab apart
 * from a superseded one. This isn't a live-connection count on purpose: a closed
 * EventSource does not always tear its request down server-side, and a leaked
 * connection that never fires 'close' would pin any such count above zero.
 */
const latestByClient = new Map<string, Connection>()

export function addConnection(conn: Connection): void {
  let set = connectionsByUser.get(conn.userId)
  if (!set) {
    set = new Set()
    connectionsByUser.set(conn.userId, set)
  }
  set.add(conn)
  latestByClient.set(conn.clientId, conn)
}

export function removeConnection(conn: Connection): void {
  const set = connectionsByUser.get(conn.userId)
  if (set) {
    set.delete(conn)
    if (set.size === 0) connectionsByUser.delete(conn.userId)
  }
  if (latestByClient.get(conn.clientId) === conn) latestByClient.delete(conn.clientId)
}

/**
 * Whether this is still the newest connection for its clientId. Must be read
 * before removeConnection.
 */
export function isLatestConnection(conn: Connection): boolean {
  return latestByClient.get(conn.clientId) === conn
}

/**
 * The user whose stream currently holds this clientId, or null if no stream
 * does. Presence uses this to refuse a heartbeat naming someone else's client:
 * clientIds are broadcast in the viewer list, so they are public to a trip and
 * cannot be treated as proof of identity on their own.
 */
export function clientOwner(clientId: string): string | null {
  return latestByClient.get(clientId)?.userId ?? null
}

/**
 * Ends every open stream. Called on shutdown: `server.close()` waits for open
 * connections to finish, and an SSE stream never finishes on its own, so
 * without this the process would hang until it was killed.
 */
export function closeAllConnections(): number {
  let closed = 0
  for (const set of connectionsByUser.values()) {
    for (const conn of set) {
      conn.res.end()
      closed++
    }
  }
  connectionsByUser.clear()
  latestByClient.clear()
  return closed
}

export function writeEvent(res: Response, event: ServerEvent): void {
  res.write(`data: ${JSON.stringify(event)}\n\n`)
}

export function sendToUser(userId: string, event: ServerEvent): void {
  const set = connectionsByUser.get(userId)
  if (!set) return
  for (const conn of set) writeEvent(conn.res, event)
}

/**
 * Sends an event to every account-linked member of a trip. Membership is
 * queried live (one indexed select) so removals take effect immediately and
 * nothing needs cache invalidation. Never rejects: mutations must not fail
 * because a broadcast did.
 */
export async function publishToTrip(tripId: string, event: ServerEvent): Promise<void> {
  try {
    const members = await db
      .select({ userId: tripMembers.userId })
      .from(tripMembers)
      .where(and(eq(tripMembers.tripId, tripId), isNotNull(tripMembers.userId)))
    for (const member of members) {
      if (member.userId) sendToUser(member.userId, event)
    }
  } catch (err) {
    logger.error({ err, tripId, event: event.type }, 'Failed to publish realtime event')
  }
}

/** The requesting client's self-assigned id, echoed on events it causes. */
export function origin(req: Request): string | null {
  const id = req.get('x-client-id')
  return id && id.length <= 100 ? id : null
}
