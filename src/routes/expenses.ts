import { and, eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { CATEGORIES } from '../constants.js'
import { db, type Tx } from '../db/index.js'
import { expenseParticipants, expenses } from '../db/schema.js'
import { notFound, validationError } from '../errors.js'
import { currentTripMember, uuidOr404 } from '../auth/middleware.js'
import { expenseJson, type ExpenseJson } from '../serialize.js'
import {
  amountSchema,
  amountToCents,
  assertMember,
  dateSchema,
  descriptionSchema,
  tripMemberIds,
} from '../validation.js'

const expenseBodySchema = z.object({
  date: dateSchema,
  description: descriptionSchema,
  category: z.enum(CATEGORIES),
  paidBy: z.string().uuid('Unknown member'),
  amount: amountSchema,
  participants: z
    .array(z.string().uuid('Unknown member'))
    .min(1, 'At least one participant is required')
    .max(100),
})

type ExpenseBody = z.infer<typeof expenseBodySchema>

/**
 * Validates member references and inserts one expense with its participants.
 * `fieldPrefix` scopes field errors for bulk bodies (e.g. "2.paidBy").
 */
async function insertExpense(
  tx: Tx,
  tripId: string,
  members: Set<string>,
  body: ExpenseBody,
  fieldPrefix = '',
): Promise<ExpenseJson> {
  assertMember(members, body.paidBy, `${fieldPrefix}paidBy`)
  const participants = [...new Set(body.participants)]
  for (const [i, memberId] of participants.entries()) {
    assertMember(members, memberId, `${fieldPrefix}participants.${i}`)
  }
  const amountCents = amountToCents(body.amount, `${fieldPrefix}amount`)

  const [expense] = await tx
    .insert(expenses)
    .values({
      tripId,
      date: body.date,
      description: body.description,
      category: body.category,
      paidBy: body.paidBy,
      amountCents,
    })
    .returning()
  await tx
    .insert(expenseParticipants)
    .values(participants.map((memberId) => ({ expenseId: expense!.id, memberId })))
  return expenseJson(expense!, participants)
}

export const expensesRouter: Router = Router({ mergeParams: true })

expensesRouter.post('/', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const body = expenseBodySchema.parse(req.body)
  const created = await db.transaction(async (tx) => {
    const members = await tripMemberIds(tx, tripId)
    return insertExpense(tx, tripId, members, body)
  })
  res.status(201).json(created)
})

/** Bulk create for CSV import confirmation — one transaction, all-or-nothing. */
expensesRouter.post('/bulk', async (req, res) => {
  const bodies = z
    .array(expenseBodySchema)
    .min(1, 'At least one expense is required')
    .max(500)
    .parse(req.body)
  const tripId = currentTripMember(req).tripId
  const created = await db.transaction(async (tx) => {
    const members = await tripMemberIds(tx, tripId)
    const results: ExpenseJson[] = []
    for (const [i, body] of bodies.entries()) {
      results.push(await insertExpense(tx, tripId, members, body, `${i}.`))
    }
    return results
  })
  res.status(201).json(created)
})

const expensePatchSchema = expenseBodySchema.partial().refine(
  (body) => Object.keys(body).length > 0,
  { message: 'Provide at least one field to update' },
)

expensesRouter.patch('/:expenseId', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const expenseId = uuidOr404(req.params.expenseId)
  const body = expensePatchSchema.parse(req.body)

  const updated = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(expenses)
      .where(and(eq(expenses.id, expenseId), eq(expenses.tripId, tripId)))
    if (!existing) throw notFound()

    const members = await tripMemberIds(tx, tripId)
    if (body.paidBy !== undefined) assertMember(members, body.paidBy, 'paidBy')
    const participants =
      body.participants !== undefined ? [...new Set(body.participants)] : undefined
    if (participants) {
      if (participants.length === 0) {
        throw validationError({ participants: 'At least one participant is required' })
      }
      for (const [i, memberId] of participants.entries()) {
        assertMember(members, memberId, `participants.${i}`)
      }
    }

    const [expense] = await tx
      .update(expenses)
      .set({
        ...(body.date !== undefined ? { date: body.date } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        ...(body.paidBy !== undefined ? { paidBy: body.paidBy } : {}),
        ...(body.amount !== undefined
          ? { amountCents: amountToCents(body.amount, 'amount') }
          : {}),
      })
      .where(eq(expenses.id, expenseId))
      .returning()

    let participantIds = participants
    if (participants) {
      await tx
        .delete(expenseParticipants)
        .where(eq(expenseParticipants.expenseId, expenseId))
      await tx
        .insert(expenseParticipants)
        .values(participants.map((memberId) => ({ expenseId, memberId })))
    } else {
      const rows = await tx
        .select({ memberId: expenseParticipants.memberId })
        .from(expenseParticipants)
        .where(eq(expenseParticipants.expenseId, expenseId))
        .orderBy(expenseParticipants.createdAt)
      participantIds = rows.map((r) => r.memberId)
    }
    return expenseJson(expense!, participantIds!)
  })
  res.json(updated)
})

expensesRouter.delete('/:expenseId', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const expenseId = uuidOr404(req.params.expenseId)
  const deleted = await db
    .delete(expenses)
    .where(and(eq(expenses.id, expenseId), eq(expenses.tripId, tripId)))
    .returning({ id: expenses.id })
  if (deleted.length === 0) throw notFound()
  res.status(204).end()
})
