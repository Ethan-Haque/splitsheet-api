import { and, eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { actorOf, recordChange } from '../activity.js'
import { db } from '../db/index.js'
import { charges } from '../db/schema.js'
import { notFound, validationError } from '../errors.js'
import { currentTripMember, requireRole, uuidOr404 } from '../auth/middleware.js'
import { chargeSnap, lockTrip, rowChange } from '../history.js'
import { chargeJson } from '../serialize.js'
import { origin, publishToTrip } from '../realtime/registry.js'
import {
  amountSchema,
  amountToCents,
  assertMember,
  descriptionSchema,
  tripMemberNames,
} from '../validation.js'

const chargeBodySchema = z
  .object({
    from: z.string().uuid('Unknown member'),
    to: z.string().uuid('Unknown member'),
    description: descriptionSchema,
    amount: amountSchema,
  })
  .superRefine((body, ctx) => {
    if (body.from === body.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'Cannot charge the same person',
      })
    }
  })

export const chargesRouter: Router = Router({ mergeParams: true })
chargesRouter.use(requireRole('editor'))

chargesRouter.post('/', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const body = chargeBodySchema.parse(req.body)

  const created = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const names = await tripMemberNames(tx, tripId)
    const members = new Set(names.keys())
    assertMember(members, body.from, 'from')
    assertMember(members, body.to, 'to')
    const [charge] = await tx
      .insert(charges)
      .values({
        tripId,
        fromMember: body.from,
        toMember: body.to,
        description: body.description,
        amountCents: amountToCents(body.amount, 'amount'),
      })
      .returning()
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'charge.added',
      refId: charge!.id,
      changes: [rowChange('charge', charge!.id, null, chargeSnap(charge!))],
      payload: {
        description: charge!.description,
        amountCents: charge!.amountCents,
        // Present for sure: assertMember passed for both ids above.
        fromName: names.get(body.from)!,
        targetName: names.get(body.to)!,
      },
    })
    return chargeJson(charge!)
  })
  void publishToTrip(tripId, {
    type: 'charge:upsert',
    tripId,
    origin: origin(req),
    charge: created,
  })
  res.status(201).json(created)
})

const chargePatchSchema = z
  .object({
    from: z.string().uuid('Unknown member'),
    to: z.string().uuid('Unknown member'),
    description: descriptionSchema,
    amount: amountSchema,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Provide at least one field to update',
  })

chargesRouter.patch('/:chargeId', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const chargeId = uuidOr404(req.params.chargeId)
  const body = chargePatchSchema.parse(req.body)

  const updated = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const [existing] = await tx
      .select()
      .from(charges)
      .where(and(eq(charges.id, chargeId), eq(charges.tripId, tripId)))
    if (!existing) throw notFound()

    const names = await tripMemberNames(tx, tripId)
    const members = new Set(names.keys())
    if (body.from !== undefined) assertMember(members, body.from, 'from')
    if (body.to !== undefined) assertMember(members, body.to, 'to')
    // Validate the merged result so a partial patch can't create from === to.
    const from = body.from ?? existing.fromMember
    const to = body.to ?? existing.toMember
    if (from === to) {
      throw validationError({ to: 'Cannot charge the same person' })
    }

    const [row] = await tx
      .update(charges)
      .set({
        fromMember: from,
        toMember: to,
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.amount !== undefined ? { amountCents: amountToCents(body.amount, 'amount') } : {}),
      })
      .where(eq(charges.id, chargeId))
      .returning()
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'charge.updated',
      refId: chargeId,
      changes: [rowChange('charge', chargeId, chargeSnap(existing), chargeSnap(row!))],
      payload: {
        description: row!.description,
        amountCents: row!.amountCents,
        fromName: names.get(from)!,
        targetName: names.get(to)!,
      },
    })
    return chargeJson(row!)
  })
  void publishToTrip(tripId, {
    type: 'charge:upsert',
    tripId,
    origin: origin(req),
    charge: updated,
  })
  res.json(updated)
})

chargesRouter.delete('/:chargeId', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const chargeId = uuidOr404(req.params.chargeId)
  await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const [deleted] = await tx
      .delete(charges)
      .where(and(eq(charges.id, chargeId), eq(charges.tripId, tripId)))
      .returning()
    if (!deleted) throw notFound()
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'charge.deleted',
      refId: deleted.id,
      changes: [rowChange('charge', deleted.id, chargeSnap(deleted), null)],
      payload: {
        description: deleted.description,
        amountCents: deleted.amountCents,
      },
    })
  })
  void publishToTrip(tripId, {
    type: 'charge:delete',
    tripId,
    origin: origin(req),
    chargeId,
  })
  res.status(204).end()
})
