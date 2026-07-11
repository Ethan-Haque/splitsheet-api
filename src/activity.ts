import { centsToDollars } from './constants.js'
import type { Db, Tx } from './db/index.js'
import { activityLog } from './db/schema.js'
import { touchTrip } from './db/touch.js'

export const ACTIVITY_TYPES = [
  'expense.added',
  'expenses.imported',
  'expense.updated',
  'expense.deleted',
  'charge.added',
  'charge.updated',
  'charge.deleted',
  'settlement.added',
  'settlement.updated',
  'settlement.deleted',
  'member.added',
  'member.removed',
  'member.joined',
] as const

export type ActivityType = (typeof ACTIVITY_TYPES)[number]

/** Everything needed to render an entry, denormalized at write time. */
export type ActivityPayload = {
  description?: string
  amountCents?: number
  /** Charge/settlement payer — may differ from the actor who recorded it. */
  fromName?: string
  /** The other person involved (payee, member added/removed). */
  targetName?: string
  /** Bulk import: how many expenses landed. */
  count?: number
}

export type ActivityActor = {
  userId: string | null
  name: string
  color: number | null
}

/** The actor shape from a trip_members row (what `currentTripMember` holds). */
export function actorOf(member: {
  userId: string | null
  name: string
  color: number
}): ActivityActor {
  return { userId: member.userId, name: member.name, color: member.color }
}

/**
 * Appends an activity entry AND bumps the trip's updatedAt, inside the
 * caller's transaction — one call per user-visible mutation (a 500-row CSV
 * import is one `expenses.imported`, not 500 entries).
 */
export async function recordChange(
  dbx: Db | Tx,
  entry: {
    tripId: string
    actor: ActivityActor
    type: ActivityType
    refId?: string
    payload?: ActivityPayload
  },
): Promise<void> {
  await dbx.insert(activityLog).values({
    tripId: entry.tripId,
    actorUserId: entry.actor.userId,
    actorName: entry.actor.name,
    actorColor: entry.actor.color,
    type: entry.type,
    refId: entry.refId ?? null,
    payload: entry.payload ?? {},
  })
  await touchTrip(dbx, entry.tripId)
}

export type ActivityItemJson = {
  id: string
  tripId: string
  tripName: string
  type: string
  actorName: string
  actorColor: number | null
  description?: string
  fromName?: string
  targetName?: string
  amount?: number
  count?: number
  createdAt: string
}

export function activityItemJson(
  row: typeof activityLog.$inferSelect & { tripName: string },
): ActivityItemJson {
  const payload = (row.payload ?? {}) as ActivityPayload
  return {
    id: row.id,
    tripId: row.tripId,
    tripName: row.tripName,
    type: row.type,
    actorName: row.actorName,
    actorColor: row.actorColor,
    ...(payload.description !== undefined ? { description: payload.description } : {}),
    ...(payload.fromName !== undefined ? { fromName: payload.fromName } : {}),
    ...(payload.targetName !== undefined ? { targetName: payload.targetName } : {}),
    ...(payload.amountCents !== undefined
      ? { amount: centsToDollars(payload.amountCents) }
      : {}),
    ...(payload.count !== undefined ? { count: payload.count } : {}),
    createdAt: row.createdAt.toISOString(),
  }
}
