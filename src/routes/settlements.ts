import { and, eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { actorOf, recordChange } from '../activity.js'
import { db } from '../db/index.js'
import { settlements } from '../db/schema.js'
import { notFound, validationError } from '../errors.js'
import { currentTripMember, requireRole, uuidOr404 } from '../auth/middleware.js'
import { settlementSnap, lockTrip, rowChange } from '../history.js'
import { settlementJson } from '../serialize.js'
import { origin, publishToTrip } from '../realtime/registry.js'
import {
  amountSchema,
  amountToCents,
  assertMember,
  dateSchema,
  tripMemberNames,
} from '../validation.js'

const settlementBodySchema = z
  .object({
    from: z.string().uuid('Unknown member'),
    to: z.string().uuid('Unknown member'),
    date: dateSchema,
    note: z.string().trim().max(200).optional(),
    amount: amountSchema,
  })
  .superRefine((body, ctx) => {
    if (body.from === body.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'Cannot settle with the same person',
      })
    }
  })

export const settlementsRouter: Router = Router({ mergeParams: true })
settlementsRouter.use(requireRole('editor'))

settlementsRouter.post('/', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const body = settlementBodySchema.parse(req.body)

  const created = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const names = await tripMemberNames(tx, tripId)
    const members = new Set(names.keys())
    assertMember(members, body.from, 'from')
    assertMember(members, body.to, 'to')
    const [settlement] = await tx
      .insert(settlements)
      .values({
        tripId,
        fromMember: body.from,
        toMember: body.to,
        date: body.date,
        note: body.note ?? '',
        amountCents: amountToCents(body.amount, 'amount'),
      })
      .returning()
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'settlement.added',
      refId: settlement!.id,
      changes: [rowChange('settlement', settlement!.id, null, settlementSnap(settlement!))],
      payload: {
        ...(settlement!.note ? { description: settlement!.note } : {}),
        amountCents: settlement!.amountCents,
        // Present for sure: assertMember passed for both ids above.
        fromName: names.get(body.from)!,
        targetName: names.get(body.to)!,
      },
    })
    return settlementJson(settlement!)
  })
  void publishToTrip(tripId, {
    type: 'settlement:upsert',
    tripId,
    origin: origin(req),
    settlement: created,
  })
  res.status(201).json(created)
})

const settlementPatchSchema = z
  .object({
    from: z.string().uuid('Unknown member'),
    to: z.string().uuid('Unknown member'),
    date: dateSchema,
    note: z.string().trim().max(200),
    amount: amountSchema,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Provide at least one field to update',
  })

settlementsRouter.patch('/:settlementId', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const settlementId = uuidOr404(req.params.settlementId)
  const body = settlementPatchSchema.parse(req.body)

  const updated = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const [existing] = await tx
      .select()
      .from(settlements)
      .where(and(eq(settlements.id, settlementId), eq(settlements.tripId, tripId)))
    if (!existing) throw notFound()

    const names = await tripMemberNames(tx, tripId)
    const members = new Set(names.keys())
    if (body.from !== undefined) assertMember(members, body.from, 'from')
    if (body.to !== undefined) assertMember(members, body.to, 'to')
    // Validate the merged result so a partial patch can't create from === to.
    const from = body.from ?? existing.fromMember
    const to = body.to ?? existing.toMember
    if (from === to) {
      throw validationError({ to: 'Cannot settle with the same person' })
    }

    const [row] = await tx
      .update(settlements)
      .set({
        fromMember: from,
        toMember: to,
        ...(body.date !== undefined ? { date: body.date } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.amount !== undefined ? { amountCents: amountToCents(body.amount, 'amount') } : {}),
      })
      .where(eq(settlements.id, settlementId))
      .returning()
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'settlement.updated',
      refId: settlementId,
      changes: [
        rowChange('settlement', settlementId, settlementSnap(existing), settlementSnap(row!)),
      ],
      payload: {
        ...(row!.note ? { description: row!.note } : {}),
        amountCents: row!.amountCents,
        fromName: names.get(from)!,
        targetName: names.get(to)!,
      },
    })
    return settlementJson(row!)
  })
  void publishToTrip(tripId, {
    type: 'settlement:upsert',
    tripId,
    origin: origin(req),
    settlement: updated,
  })
  res.json(updated)
})

settlementsRouter.delete('/:settlementId', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const settlementId = uuidOr404(req.params.settlementId)
  await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const [deleted] = await tx
      .delete(settlements)
      .where(and(eq(settlements.id, settlementId), eq(settlements.tripId, tripId)))
      .returning()
    if (!deleted) throw notFound()
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'settlement.deleted',
      refId: deleted.id,
      changes: [rowChange('settlement', deleted.id, settlementSnap(deleted), null)],
      payload: {
        ...(deleted.note ? { description: deleted.note } : {}),
        amountCents: deleted.amountCents,
      },
    })
  })
  void publishToTrip(tripId, {
    type: 'settlement:delete',
    tripId,
    origin: origin(req),
    settlementId,
  })
  res.status(204).end()
})
