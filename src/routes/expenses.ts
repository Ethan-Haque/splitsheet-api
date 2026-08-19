import { and, eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { CATEGORIES, SPLIT_MODES, type SplitMode } from '../constants.js'
import { actorOf, recordChange } from '../activity.js'
import { db, type Tx } from '../db/index.js'
import { expenseParticipants, expenses } from '../db/schema.js'
import { notFound, validationError } from '../errors.js'
import { currentTripMember, uuidOr404 } from '../auth/middleware.js'
import { expenseJson, type ExpenseJson, type ParticipantRow } from '../serialize.js'
import { origin, publishToTrip } from '../realtime/registry.js'
import { unlinkReceipt } from '../storage.js'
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
  splitMode: z.enum(SPLIT_MODES).optional(),
  // Per-participant share weights ('shares') or dollars ('exact').
  splits: z.record(z.string().uuid('Unknown member'), z.number()).optional(),
  // A path minted by POST /receipts; null clears it. Restricted so a client
  // can't stash an arbitrary URL in the field.
  receiptUrl: z
    .string()
    .regex(/^\/uploads\/receipts\/[A-Za-z0-9._-]+$/, 'Invalid receipt')
    .nullable()
    .optional(),
})

type ExpenseBody = z.infer<typeof expenseBodySchema>

/**
 * Validates a split against its participants and returns the per-participant
 * rows to store. Shares must be positive integers; exact amounts must sum to
 * the expense total to the cent.
 */
function participantRows(
  mode: SplitMode,
  participants: string[],
  splits: Record<string, number> | undefined,
  amountCents: number,
  fieldPrefix = '',
): ParticipantRow[] {
  if (mode === 'equal') {
    if (splits && Object.keys(splits).length > 0) {
      throw validationError({
        [`${fieldPrefix}splits`]: 'Equal splits take no per-person values',
      })
    }
    return participants.map((memberId) => ({
      memberId,
      shareUnits: null,
      amountCents: null,
    }))
  }

  for (const key of Object.keys(splits ?? {})) {
    if (!participants.includes(key)) {
      throw validationError({
        [`${fieldPrefix}splits`]: 'Splits reference someone outside the participants',
      })
    }
  }

  if (mode === 'shares') {
    return participants.map((memberId) => {
      const units = splits?.[memberId]
      if (units === undefined || !Number.isInteger(units) || units < 1 || units > 1_000_000) {
        throw validationError({
          [`${fieldPrefix}splits`]: 'Every participant needs a whole share of at least 1',
        })
      }
      return { memberId, shareUnits: units, amountCents: null }
    })
  }

  // mode === 'exact'
  const rows = participants.map((memberId) => {
    const dollars = splits?.[memberId]
    if (dollars === undefined || !Number.isFinite(dollars) || dollars <= 0) {
      throw validationError({
        [`${fieldPrefix}splits`]: 'Every participant needs an amount above zero',
      })
    }
    return {
      memberId,
      shareUnits: null,
      amountCents: amountToCents(dollars, `${fieldPrefix}splits`),
    }
  })
  const sum = rows.reduce((s, r) => s + (r.amountCents ?? 0), 0)
  if (sum !== amountCents) {
    throw validationError({
      [`${fieldPrefix}splits`]: 'Per-person amounts must add up to the total',
    })
  }
  return rows
}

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
  const splitMode = body.splitMode ?? 'equal'
  const rows = participantRows(splitMode, participants, body.splits, amountCents, fieldPrefix)

  const [expense] = await tx
    .insert(expenses)
    .values({
      tripId,
      date: body.date,
      description: body.description,
      category: body.category,
      paidBy: body.paidBy,
      amountCents,
      splitMode,
      receiptUrl: body.receiptUrl ?? null,
    })
    .returning()
  await tx
    .insert(expenseParticipants)
    .values(rows.map((row) => ({ expenseId: expense!.id, ...row })))
  return expenseJson(expense!, rows)
}

export const expensesRouter: Router = Router({ mergeParams: true })

expensesRouter.post('/', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const body = expenseBodySchema.parse(req.body)
  const created = await db.transaction(async (tx) => {
    const members = await tripMemberIds(tx, tripId)
    const expense = await insertExpense(tx, tripId, members, body)
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'expense.added',
      refId: expense.id,
      payload: {
        description: expense.description,
        amountCents: amountToCents(expense.amount, 'amount'),
      },
    })
    return expense
  })
  void publishToTrip(tripId, {
    type: 'expense:upsert',
    tripId,
    origin: origin(req),
    expenses: [created],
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
  const member = currentTripMember(req)
  const tripId = member.tripId
  const created = await db.transaction(async (tx) => {
    const members = await tripMemberIds(tx, tripId)
    const results: ExpenseJson[] = []
    for (const [i, body] of bodies.entries()) {
      results.push(await insertExpense(tx, tripId, members, body, `${i}.`))
    }
    // One feed entry for the whole import, not one per row.
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'expenses.imported',
      payload: {
        count: results.length,
        amountCents: results.reduce((sum, e) => sum + amountToCents(e.amount, 'amount'), 0),
      },
    })
    return results
  })
  void publishToTrip(tripId, {
    type: 'expense:upsert',
    tripId,
    origin: origin(req),
    expenses: created,
  })
  res.status(201).json(created)
})

const expensePatchSchema = expenseBodySchema
  .partial()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Provide at least one field to update',
  })

expensesRouter.patch('/:expenseId', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const expenseId = uuidOr404(req.params.expenseId)
  const body = expensePatchSchema.parse(req.body)

  const { expense: updated, replacedReceipt } = await db.transaction(async (tx) => {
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

    const existingRows = await tx
      .select({
        memberId: expenseParticipants.memberId,
        shareUnits: expenseParticipants.shareUnits,
        amountCents: expenseParticipants.amountCents,
      })
      .from(expenseParticipants)
      .where(eq(expenseParticipants.expenseId, expenseId))
      .orderBy(expenseParticipants.createdAt)

    // Validate the merged result: any patched field combines with what's
    // stored, so a partial patch can't leave the split inconsistent.
    const effectiveMode = body.splitMode ?? existing.splitMode
    const effectiveParticipants = participants ?? existingRows.map((r) => r.memberId)
    const effectiveAmountCents =
      body.amount !== undefined ? amountToCents(body.amount, 'amount') : existing.amountCents
    const effectiveSplits =
      body.splits !== undefined
        ? body.splits
        : effectiveMode === 'equal'
          ? undefined
          : Object.fromEntries(
              existingRows.map((r) => [
                r.memberId,
                existing.splitMode === 'exact' ? (r.amountCents ?? 0) / 100 : (r.shareUnits ?? 1),
              ]),
            )
    const rows = participantRows(
      effectiveMode,
      effectiveParticipants,
      effectiveSplits,
      effectiveAmountCents,
    )

    const [expense] = await tx
      .update(expenses)
      .set({
        ...(body.date !== undefined ? { date: body.date } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        ...(body.paidBy !== undefined ? { paidBy: body.paidBy } : {}),
        ...(body.receiptUrl !== undefined ? { receiptUrl: body.receiptUrl } : {}),
        amountCents: effectiveAmountCents,
        splitMode: effectiveMode,
      })
      .where(eq(expenses.id, expenseId))
      .returning()

    await tx.delete(expenseParticipants).where(eq(expenseParticipants.expenseId, expenseId))
    await tx.insert(expenseParticipants).values(rows.map((row) => ({ expenseId, ...row })))
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'expense.updated',
      refId: expenseId,
      payload: {
        description: expense!.description,
        amountCents: expense!.amountCents,
      },
    })
    return {
      expense: expenseJson(expense!, rows),
      // Only when the patch actually swapped the image out; an unchanged or
      // absent receiptUrl must leave the stored file alone.
      replacedReceipt:
        body.receiptUrl !== undefined && existing.receiptUrl !== body.receiptUrl
          ? existing.receiptUrl
          : null,
    }
  })
  await unlinkReceipt(replacedReceipt)
  void publishToTrip(tripId, {
    type: 'expense:upsert',
    tripId,
    origin: origin(req),
    expenses: [updated],
  })
  res.json(updated)
})

expensesRouter.delete('/:expenseId', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const expenseId = uuidOr404(req.params.expenseId)
  const removed = await db.transaction(async (tx) => {
    // Full returning: the feed entry keeps the deleted row's description.
    const [deleted] = await tx
      .delete(expenses)
      .where(and(eq(expenses.id, expenseId), eq(expenses.tripId, tripId)))
      .returning()
    if (!deleted) throw notFound()
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'expense.deleted',
      refId: deleted.id,
      payload: {
        description: deleted.description,
        amountCents: deleted.amountCents,
      },
    })
    return deleted
  })
  // After the commit: an orphaned file is recoverable, a deleted file whose
  // transaction then rolled back is not.
  await unlinkReceipt(removed.receiptUrl)
  void publishToTrip(tripId, {
    type: 'expense:delete',
    tripId,
    origin: origin(req),
    expenseId,
  })
  res.status(204).end()
})
