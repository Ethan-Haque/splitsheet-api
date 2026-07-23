import { and, asc, count, eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db/index.js'
import { expenseComments, expenses } from '../db/schema.js'
import { ApiError, notFound } from '../errors.js'
import { currentTripMember, currentUser, uuidOr404 } from '../auth/middleware.js'
import { commentJson } from '../serialize.js'
import { origin, publishToTrip } from '../realtime/registry.js'

const commentBodySchema = z.object({
  body: z.string().trim().min(1, 'Comment cannot be empty').max(2000),
})

/**
 * Per-expense comment threads. Comments are intentionally separate from the
 * money model: they carry no amount and never touch balances, so posting one
 * does not bump the trip's updatedAt. Membership is already enforced by
 * `withTripMember` on the parent router.
 */
export const expenseCommentsRouter: Router = Router({ mergeParams: true })

expenseCommentsRouter.get('/', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const expenseId = uuidOr404((req.params as { expenseId?: string }).expenseId)
  const rows = await db
    .select()
    .from(expenseComments)
    .where(and(eq(expenseComments.tripId, tripId), eq(expenseComments.expenseId, expenseId)))
    .orderBy(asc(expenseComments.createdAt))
  res.json(rows.map(commentJson))
})

expenseCommentsRouter.post('/', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const expenseId = uuidOr404((req.params as { expenseId?: string }).expenseId)
  const { body } = commentBodySchema.parse(req.body)
  const user = currentUser(req)

  // The comment's FK would enforce this, but a clean 404 beats a constraint
  // error when the expense belongs to another trip (or was just deleted).
  const [expense] = await db
    .select({ id: expenses.id })
    .from(expenses)
    .where(and(eq(expenses.id, expenseId), eq(expenses.tripId, tripId)))
  if (!expense) throw notFound()

  const [created] = await db
    .insert(expenseComments)
    .values({
      tripId,
      expenseId,
      authorMemberId: member.id,
      authorUserId: user.id,
      authorName: member.name,
      authorColor: member.color,
      body,
    })
    .returning()
  const comment = commentJson(created!)
  void publishToTrip(tripId, {
    type: 'comment:upsert',
    tripId,
    origin: origin(req),
    comment,
  })
  res.status(201).json(comment)
})

/** Comment counts per expense for the whole trip, to seed the badges once. */
export const commentsRouter: Router = Router({ mergeParams: true })

commentsRouter.get('/counts', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const rows = await db
    .select({ expenseId: expenseComments.expenseId, total: count() })
    .from(expenseComments)
    .where(eq(expenseComments.tripId, tripId))
    .groupBy(expenseComments.expenseId)
  const counts: Record<string, number> = {}
  for (const row of rows) counts[row.expenseId] = row.total
  res.json({ counts })
})

commentsRouter.delete('/:commentId', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const commentId = uuidOr404(req.params.commentId)

  const [existing] = await db
    .select()
    .from(expenseComments)
    .where(and(eq(expenseComments.id, commentId), eq(expenseComments.tripId, tripId)))
  if (!existing) throw notFound()
  // The author can remove their own comment; the trip owner can remove any.
  const user = currentUser(req)
  if (existing.authorUserId !== user.id && member.role !== 'owner') {
    throw new ApiError(403, 'Only the author or the trip owner can delete this comment')
  }

  await db.delete(expenseComments).where(eq(expenseComments.id, commentId))
  void publishToTrip(tripId, {
    type: 'comment:delete',
    tripId,
    origin: origin(req),
    expenseId: existing.expenseId,
    commentId,
  })
  res.status(204).end()
})
