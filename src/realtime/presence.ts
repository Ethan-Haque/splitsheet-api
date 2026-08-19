import { Router } from 'express'
import { z } from 'zod'
import { currentTripMember, currentUser } from '../auth/middleware.js'
import { ApiError } from '../errors.js'
import type { EditingState, ViewerJson } from './events.js'
import { clientOwner, publishToTrip } from './registry.js'

/**
 * Who is currently viewing each trip and what they are editing. Ephemeral,
 * in-memory only. Entries normally die with an explicit leave report or the
 * client's SSE disconnect; the TTL sweep is the safety net for clients that
 * vanish without either (e.g. network loss where the socket lingers).
 */

type PresenceEntry = {
  clientId: string
  userId: string
  name: string
  editing: EditingState
  lastSeen: number
}

/** tripId → clientId → entry */
const presenceByTrip = new Map<string, Map<string, PresenceEntry>>()

const SWEEP_INTERVAL_MS = 30_000
const STALE_AFTER_MS = 60_000

export function tripViewers(tripId: string): ViewerJson[] {
  const entries = presenceByTrip.get(tripId)
  if (!entries) return []
  return [...entries.values()].map(({ clientId, userId, name, editing }) => ({
    clientId,
    userId,
    name,
    editing,
  }))
}

/** Trips that currently have at least one viewer. */
export function tripsWithViewers(): string[] {
  return [...presenceByTrip.keys()]
}

function broadcastSnapshot(tripId: string): void {
  void publishToTrip(tripId, {
    type: 'presence',
    tripId,
    viewers: tripViewers(tripId),
  })
}

/**
 * Refuses a heartbeat that names a clientId belonging to another account.
 * Viewer lists broadcast every clientId to every member of a trip, so a member
 * knows their peers' ids by design; without this check they could use one to
 * drop a peer from the list (`viewing: false`) or take over their entry.
 *
 * Ownership is whichever is known: the live SSE stream holding the id, else the
 * presence entry already recorded under it. An id nobody holds is free to claim
 * — that is the normal case for a client heartbeating before its stream opens.
 */
function assertOwnsClient(tripId: string, clientId: string, userId: string): void {
  const streamOwner = clientOwner(clientId)
  const entryOwner = presenceByTrip.get(tripId)?.get(clientId)?.userId
  const owner = streamOwner ?? entryOwner
  if (owner !== undefined && owner !== null && owner !== userId) {
    throw new ApiError(403, 'That client id belongs to another session')
  }
}

function setPresence(
  tripId: string,
  entry: Omit<PresenceEntry, 'lastSeen'>,
  viewing: boolean,
): void {
  let entries = presenceByTrip.get(tripId)
  if (!viewing) {
    if (!entries?.delete(entry.clientId)) return // nothing changed, no broadcast
    if (entries.size === 0) presenceByTrip.delete(tripId)
    broadcastSnapshot(tripId)
    return
  }
  if (!entries) {
    entries = new Map()
    presenceByTrip.set(tripId, entries)
  }
  entries.set(entry.clientId, { ...entry, lastSeen: Date.now() })
  broadcastSnapshot(tripId)
}

/** Drops a disconnected client from every trip it was viewing. */
export function clearClientPresence(clientId: string): void {
  for (const [tripId, entries] of presenceByTrip) {
    if (!entries.delete(clientId)) continue
    if (entries.size === 0) presenceByTrip.delete(tripId)
    broadcastSnapshot(tripId)
  }
}

/** Drops a removed member's presence (their SSE connection stays open). */
export function evictUserFromTrip(tripId: string, userId: string): void {
  const entries = presenceByTrip.get(tripId)
  if (!entries) return
  let changed = false
  for (const [clientId, entry] of entries) {
    if (entry.userId === userId) {
      entries.delete(clientId)
      changed = true
    }
  }
  if (entries.size === 0) presenceByTrip.delete(tripId)
  if (changed) broadcastSnapshot(tripId)
}

export function clearTripPresence(tripId: string): void {
  presenceByTrip.delete(tripId)
}

function sweepStale(): void {
  const cutoff = Date.now() - STALE_AFTER_MS
  for (const [tripId, entries] of presenceByTrip) {
    let changed = false
    for (const [clientId, entry] of entries) {
      if (entry.lastSeen < cutoff) {
        entries.delete(clientId)
        changed = true
      }
    }
    if (entries.size === 0) presenceByTrip.delete(tripId)
    if (changed) broadcastSnapshot(tripId)
  }
}

setInterval(sweepStale, SWEEP_INTERVAL_MS).unref()

const presenceBodySchema = z.object({
  clientId: z.string().min(1).max(100),
  viewing: z.boolean(),
  editing: z
    .object({
      expenseId: z.string().min(1).max(100),
      field: z.string().min(1).max(50),
      drafts: z
        .record(z.string().max(50), z.string().max(500))
        .refine((d) => Object.keys(d).length <= 20, 'Too many draft fields'),
    })
    .nullable(),
})

/** Mounted under /api/trips/:tripId/presence, behind withTripMember. */
export const presenceRouter: Router = Router({ mergeParams: true })

presenceRouter.post('/', (req, res) => {
  const member = currentTripMember(req)
  const body = presenceBodySchema.parse(req.body)
  const user = currentUser(req)
  assertOwnsClient(member.tripId, body.clientId, user.id)
  setPresence(
    member.tripId,
    {
      clientId: body.clientId,
      userId: user.id,
      name: member.name,
      editing: body.editing,
    },
    body.viewing,
  )
  res.status(204).end()
})
