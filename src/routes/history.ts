import { and, desc, eq, gte, gt, inArray, isNull, lt, max } from 'drizzle-orm'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { activityItemJson, actorOf, recordChange, type ActivityPayload } from '../activity.js'
import { currentTripMember, requireRole, uuidOr404 } from '../auth/middleware.js'
import { db, type Tx } from '../db/index.js'
import { activityLog, trips } from '../db/schema.js'
import { ApiError, notFound } from '../errors.js'
import {
  applyPlan,
  isRevertible,
  lockTrip,
  memberIdsIn,
  memberNames,
  planRestore,
  planRevert,
  resolveSuperseded,
  snapJson,
  type RowChange,
} from '../history.js'
import { origin, publishToTrip } from '../realtime/registry.js'
import { loadTripJson } from '../serialize.js'
import { parseLimit } from './activity.js'

export const historyRouter: Router = Router({ mergeParams: true })

const entryColumns = {
  id: activityLog.id,
  tripId: activityLog.tripId,
  seq: activityLog.seq,
  actorUserId: activityLog.actorUserId,
  actorName: activityLog.actorName,
  actorColor: activityLog.actorColor,
  type: activityLog.type,
  refId: activityLog.refId,
  payload: activityLog.payload,
  changes: activityLog.changes,
  createdAt: activityLog.createdAt,
  tripName: trips.name,
}

/**
 * The newest entry written before history existed. Restoring past it would
 * need snapshots that were never taken.
 */
async function legacyFloor(dbx: typeof db | Tx, tripId: string): Promise<number> {
  const [row] = await dbx
    .select({ value: max(activityLog.seq) })
    .from(activityLog)
    .where(and(eq(activityLog.tripId, tripId), isNull(activityLog.changes)))
  return row?.value ?? 0
}

/** Every undo and restore on the trip, for marking what they took back out. */
async function supersededLookup(tripId: string) {
  const actions = await db
    .select({
      id: activityLog.id,
      seq: activityLog.seq,
      type: activityLog.type,
      refId: activityLog.refId,
      actorName: activityLog.actorName,
      createdAt: activityLog.createdAt,
      payload: activityLog.payload,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.tripId, tripId),
        inArray(activityLog.type, ['history.reverted', 'history.restored']),
      ),
    )
  const pointIds = actions
    .filter((a) => a.type === 'history.restored' && a.refId)
    .map((a) => a.refId!)
  const points =
    pointIds.length === 0
      ? []
      : await db
          .select({ id: activityLog.id, seq: activityLog.seq })
          .from(activityLog)
          .where(inArray(activityLog.id, pointIds))
  const pointSeq = new Map(points.map((p) => [p.id, p.seq]))
  return resolveSuperseded(
    actions.map((a) => {
      const seq = a.refId ? pointSeq.get(a.refId) : undefined
      return {
        ...a,
        ...(a.type === 'history.restored' && seq !== undefined
          ? {
              restoreFrom: {
                seq,
                inclusive: (a.payload as ActivityPayload).position === 'before',
              },
            }
          : {}),
      }
    }),
  )
}

/** Newest first; `?before=<entry id>` pages back. Every member may read it. */
historyRouter.get('/', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const limit = parseLimit(req.query.limit, 50, 200)

  let beforeSeq: number | null = null
  if (typeof req.query.before === 'string') {
    const [cursor] = await db
      .select({ seq: activityLog.seq })
      .from(activityLog)
      .where(and(eq(activityLog.id, uuidOr404(req.query.before)), eq(activityLog.tripId, tripId)))
    if (!cursor) throw notFound()
    beforeSeq = cursor.seq
  }

  // One more than the page, to know whether there's an older page.
  const rows = await db
    .select(entryColumns)
    .from(activityLog)
    .innerJoin(trips, eq(trips.id, activityLog.tripId))
    .where(
      and(
        eq(activityLog.tripId, tripId),
        beforeSeq === null ? undefined : lt(activityLog.seq, beforeSeq),
      ),
    )
    .orderBy(desc(activityLog.seq))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const floor = await legacyFloor(db, tripId)
  const supersededOf = await supersededLookup(tripId)

  const allChanges = page.flatMap((r) => (r.changes as RowChange[] | null) ?? [])
  const names = await db.transaction((tx) =>
    memberNames(tx, tripId, memberIdsIn(allChanges), allChanges),
  )

  res.json({
    items: page.map((r) => {
      const changes = r.changes as RowChange[] | null
      const superseded = supersededOf(r)
      return {
        ...activityItemJson(r),
        refId: r.refId,
        // Already taken back out: undoing it again would do nothing useful.
        revertible: isRevertible(r.type, changes) && !superseded,
        superseded: superseded
          ? {
              kind: superseded.kind,
              byActivityId: superseded.byActivityId,
              actorName: superseded.actorName,
              createdAt: superseded.createdAt.toISOString(),
            }
          : null,
        // "Restore to here" = the state right after this entry.
        restorable: r.seq >= floor,
        changes: (changes ?? []).map((c) => ({
          entity: c.entity,
          id: c.id,
          before: snapJson(c.entity, c.before),
          after: snapJson(c.entity, c.after),
        })),
      }
    }),
    memberNames: names,
    hasMore: rows.length > limit,
  })
})

async function loadEntry(tx: Tx, tripId: string, id: string) {
  const [entry] = await tx
    .select()
    .from(activityLog)
    .where(and(eq(activityLog.id, id), eq(activityLog.tripId, tripId)))
  if (!entry) throw notFound()
  return entry
}

/** Logs the net row changes as their own entry, then pushes the new state. */
/**
 * What a history entry says it acted on. Undoing an undo is a redo of the
 * original, so undo/redo chains collapse to "redid / undid <the change>"
 * instead of nesting. Anything else keeps one level of its own target, enough
 * for "undid Olive's restore to just after <entry>".
 */
function describeTarget(
  type: 'history.reverted' | 'history.restored',
  target: typeof activityLog.$inferSelect,
): Pick<ActivityPayload, 'of' | 'redo'> {
  const payload = target.payload as ActivityPayload
  if (type === 'history.reverted' && target.type === 'history.reverted' && payload.of) {
    return { of: payload.of, ...(payload.redo ? {} : { redo: true }) }
  }
  const { of: inner, redo: _redo, ...rest } = payload
  return {
    of: {
      type: target.type,
      actorName: target.actorName,
      payload: {
        ...rest,
        ...(inner
          ? { of: { type: inner.type, actorName: inner.actorName, payload: flat(inner.payload) } }
          : {}),
      },
    },
  }
}

/** A payload without nested targets, so stored references stay one level deep. */
function flat(payload: ActivityPayload): ActivityPayload {
  const { of: _of, redo: _redo, position: _position, ...rest } = payload
  return rest
}

async function finish(
  req: Request,
  tx: Tx,
  type: 'history.reverted' | 'history.restored',
  target: typeof activityLog.$inferSelect,
  applied: RowChange[],
  position?: 'after' | 'before',
) {
  const member = currentTripMember(req)
  await recordChange(tx, {
    tripId: member.tripId,
    actor: actorOf(member),
    type,
    refId: target.id,
    payload: {
      count: applied.length,
      ...describeTarget(type, target),
      ...(position ? { position } : {}),
    },
    changes: applied,
  })
  return loadTripJson(tx, member.tripId)
}

historyRouter.post('/:activityId/revert', requireRole('owner'), async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const activityId = uuidOr404(req.params.activityId as string)

  const trip = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const entry = await loadEntry(tx, tripId, activityId)
    const changes = entry.changes as RowChange[] | null
    if (!isRevertible(entry.type, changes)) {
      throw new ApiError(409, 'This entry can’t be undone', { history: 'not_revertible' })
    }
    const applied = await applyPlan(tx, tripId, planRevert(changes!))
    if (applied.length === 0) {
      throw new ApiError(409, 'Nothing left to undo', { history: 'nothing_to_do' })
    }
    return finish(req, tx, 'history.reverted', entry, applied)
  })
  void publishToTrip(tripId, { type: 'trip:snapshot', tripId, origin: origin(req), trip })
  res.json(trip)
})

const restoreSchema = z.object({
  activityId: z.string().uuid('Unknown entry'),
  // 'after' (default): as the sheet was right after the entry. 'before': as
  // it was just before it, the fallback when one change can't be undone alone.
  position: z.enum(['after', 'before']).optional(),
})

historyRouter.post('/restore', requireRole('owner'), async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const body = restoreSchema.parse(req.body)

  const trip = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const point = await loadEntry(tx, tripId, body.activityId)
    const inclusive = body.position === 'before'
    if (point.seq < (await legacyFloor(tx, tripId)) || (inclusive && !point.changes)) {
      throw new ApiError(409, 'History doesn’t reach back that far', { history: 'too_old' })
    }
    const later = await tx
      .select({ changes: activityLog.changes })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.tripId, tripId),
          inclusive ? gte(activityLog.seq, point.seq) : gt(activityLog.seq, point.seq),
        ),
      )
      .orderBy(desc(activityLog.seq))
    const applied = await applyPlan(
      tx,
      tripId,
      planRestore(later.map((r) => r.changes as RowChange[])),
    )
    if (applied.length === 0) {
      throw new ApiError(409, 'The sheet already looks like this', { history: 'nothing_to_do' })
    }
    return finish(req, tx, 'history.restored', point, applied, body.position ?? 'after')
  })
  void publishToTrip(tripId, { type: 'trip:snapshot', tripId, origin: origin(req), trip })
  res.json(trip)
})
