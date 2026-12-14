import { centsToDollars } from './constants.js'
import type { Db, Tx } from './db/index.js'
import { activityLog } from './db/schema.js'
import { touchTrip } from './db/touch.js'
import { isNoop, type RowChange } from './history.js'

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
  'settlement.confirmed',
  'settlement.disputed',
  'member.added',
  'member.removed',
  'member.joined',
  'member.role_changed',
  'trip.created',
  'trip.updated',
  'history.reverted',
  'history.restored',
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
  /** Bulk import: how many expenses landed; history: how many rows changed. */
  count?: number
  /** member.role_changed: the role granted. */
  role?: string
  /**
   * history.*: the entry undone or restored to, copied at write time so the
   * line still reads right however far back that entry has scrolled.
   */
  of?: { type: string; actorName: string; payload: ActivityPayload }
  /** history.restored: the sheet as it was just after or just before `of`. */
  position?: 'after' | 'before'
  /** history.reverted: this undid an undo, so `of` is back in force. */
  redo?: true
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
    /** Row snapshots that make the entry revertible (see history.ts). */
    changes?: RowChange[]
  },
): Promise<void> {
  // Saving a form untouched still sends a PATCH; it shouldn't show up as an
  // edit anyone has to read past or could undo.
  if (entry.changes && isNoop(entry.changes)) return
  // Touch first: the trip row lock it takes orders `seq` by commit.
  await touchTrip(dbx, entry.tripId)
  await dbx.insert(activityLog).values({
    tripId: entry.tripId,
    actorUserId: entry.actor.userId,
    actorName: entry.actor.name,
    actorColor: entry.actor.color,
    type: entry.type,
    refId: entry.refId ?? null,
    payload: entry.payload ?? {},
    changes: entry.changes ?? null,
  })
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
  role?: string
  of?: ActivityRefJson
  position?: 'after' | 'before'
  redo?: true
  createdAt: string
}

/** The entry a history.* entry acted on, in the same shape minus its framing. */
export type ActivityRefJson = {
  type: string
  actorName: string
  description?: string
  fromName?: string
  targetName?: string
  amount?: number
  count?: number
  role?: string
  /** An undo or restore target's own target, one level deep. */
  of?: ActivityRefJson
  position?: 'after' | 'before'
}

function refJson(of: NonNullable<ActivityPayload['of']>): ActivityRefJson {
  return {
    type: of.type,
    actorName: of.actorName,
    ...payloadFields(of.payload),
    ...(of.payload.of ? { of: refJson(of.payload.of) } : {}),
    ...(of.payload.position !== undefined ? { position: of.payload.position } : {}),
  }
}

function payloadFields(payload: ActivityPayload) {
  return {
    ...(payload.description !== undefined ? { description: payload.description } : {}),
    ...(payload.fromName !== undefined ? { fromName: payload.fromName } : {}),
    ...(payload.targetName !== undefined ? { targetName: payload.targetName } : {}),
    ...(payload.amountCents !== undefined ? { amount: centsToDollars(payload.amountCents) } : {}),
    ...(payload.count !== undefined ? { count: payload.count } : {}),
    ...(payload.role !== undefined ? { role: payload.role } : {}),
  }
}

export function activityItemJson(
  row: Pick<
    typeof activityLog.$inferSelect,
    'id' | 'tripId' | 'type' | 'actorName' | 'actorColor' | 'payload' | 'createdAt'
  > & { tripName: string },
): ActivityItemJson {
  const payload = (row.payload ?? {}) as ActivityPayload
  return {
    id: row.id,
    tripId: row.tripId,
    tripName: row.tripName,
    type: row.type,
    actorName: row.actorName,
    actorColor: row.actorColor,
    ...payloadFields(payload),
    ...(payload.of ? { of: refJson(payload.of) } : {}),
    ...(payload.position !== undefined ? { position: payload.position } : {}),
    ...(payload.redo ? { redo: true as const } : {}),
    createdAt: row.createdAt.toISOString(),
  }
}
