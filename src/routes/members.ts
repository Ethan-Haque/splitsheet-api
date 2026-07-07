import { and, count, eq, or } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db/index.js'
import { charges, expenseParticipants, expenses, tripMembers } from '../db/schema.js'
import { ApiError, notFound } from '../errors.js'
import { currentTripMember, uuidOr404 } from '../auth/middleware.js'
import { colorSchema, nameSchema } from '../validation.js'

const memberBodySchema = z.object({
  name: nameSchema,
  color: colorSchema.optional(),
})

/** Cycles palette colors 1–5 by how many members the trip already has. */
export function nextColor(existingCount: number): number {
  return (existingCount % 5) + 1
}

export const membersRouter: Router = Router({ mergeParams: true })

/** Adds a ghost member (no linked account; claimable later via an invite). */
membersRouter.post('/', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const body = memberBodySchema.parse(req.body)

  const created = await db.transaction(async (tx) => {
    const [{ value: existing }] = (await tx
      .select({ value: count() })
      .from(tripMembers)
      .where(eq(tripMembers.tripId, tripId))) as [{ value: number }]
    const [member] = await tx
      .insert(tripMembers)
      .values({
        tripId,
        userId: null,
        name: body.name,
        color: body.color ?? nextColor(existing),
        role: 'member',
      })
      .returning()
    return member!
  })
  res
    .status(201)
    .json({ id: created.id, name: created.name, color: created.color, userId: created.userId })
})

membersRouter.delete('/:memberId', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const memberId = uuidOr404(req.params.memberId)

  const [member] = await db
    .select()
    .from(tripMembers)
    .where(and(eq(tripMembers.id, memberId), eq(tripMembers.tripId, tripId)))
  if (!member) throw notFound()
  if (member.role === 'owner') {
    throw new ApiError(409, 'The trip owner cannot be removed')
  }

  const [paid, participating, charged] = await Promise.all([
    db.select({ id: expenses.id }).from(expenses).where(eq(expenses.paidBy, memberId)).limit(1),
    db
      .select({ id: expenseParticipants.expenseId })
      .from(expenseParticipants)
      .where(eq(expenseParticipants.memberId, memberId))
      .limit(1),
    db
      .select({ id: charges.id })
      .from(charges)
      .where(or(eq(charges.fromMember, memberId), eq(charges.toMember, memberId)))
      .limit(1),
  ])
  if (paid.length > 0 || participating.length > 0 || charged.length > 0) {
    throw new ApiError(
      409,
      'This member is referenced by expenses or charges and cannot be removed',
    )
  }

  await db.delete(tripMembers).where(eq(tripMembers.id, memberId))
  res.status(204).end()
})
