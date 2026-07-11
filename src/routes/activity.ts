import { and, desc, eq } from 'drizzle-orm'
import { Router } from 'express'
import { activityItemJson } from '../activity.js'
import { db } from '../db/index.js'
import { activityLog, tripMembers, trips } from '../db/schema.js'
import { currentUser } from '../auth/middleware.js'

/** Clamped ?limit= with a default; garbage falls back to the default. */
export function parseLimit(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === 'string' ? Number.parseInt(raw, 10) : NaN
  if (!Number.isInteger(n) || n < 1) return fallback
  return Math.min(n, max)
}

export const activityRouter: Router = Router()

/** Newest activity across every trip the caller belongs to. */
activityRouter.get('/', async (req, res) => {
  const userId = currentUser(req).id
  const limit = parseLimit(req.query.limit, 20, 100)
  const rows = await db
    .select({
      id: activityLog.id,
      tripId: activityLog.tripId,
      actorUserId: activityLog.actorUserId,
      actorName: activityLog.actorName,
      actorColor: activityLog.actorColor,
      type: activityLog.type,
      refId: activityLog.refId,
      payload: activityLog.payload,
      createdAt: activityLog.createdAt,
      tripName: trips.name,
    })
    .from(activityLog)
    .innerJoin(
      tripMembers,
      and(
        eq(tripMembers.tripId, activityLog.tripId),
        eq(tripMembers.userId, userId),
      ),
    )
    .innerJoin(trips, eq(trips.id, activityLog.tripId))
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
    .limit(limit)
  res.json({ items: rows.map(activityItemJson) })
})
