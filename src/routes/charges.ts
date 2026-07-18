import { and, eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db/index.js'
import { charges } from '../db/schema.js'
import { notFound } from '../errors.js'
import { currentTripMember, uuidOr404 } from '../auth/middleware.js'
import { chargeJson } from '../serialize.js'
import { origin, publishToTrip } from '../realtime/registry.js'
import {
  amountSchema,
  amountToCents,
  assertMember,
  descriptionSchema,
  tripMemberIds,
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

chargesRouter.post('/', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const body = chargeBodySchema.parse(req.body)

  const created = await db.transaction(async (tx) => {
    const members = await tripMemberIds(tx, tripId)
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

chargesRouter.delete('/:chargeId', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const chargeId = uuidOr404(req.params.chargeId)
  const deleted = await db
    .delete(charges)
    .where(and(eq(charges.id, chargeId), eq(charges.tripId, tripId)))
    .returning({ id: charges.id })
  if (deleted.length === 0) throw notFound()
  void publishToTrip(tripId, {
    type: 'charge:delete',
    tripId,
    origin: origin(req),
    chargeId,
  })
  res.status(204).end()
})
