import { and, eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db/index.js'
import { settlements } from '../db/schema.js'
import { notFound } from '../errors.js'
import { currentTripMember, uuidOr404 } from '../auth/middleware.js'
import { settlementJson } from '../serialize.js'
import { origin, publishToTrip } from '../realtime/registry.js'
import {
  amountSchema,
  amountToCents,
  assertMember,
  dateSchema,
  tripMemberIds,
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

settlementsRouter.post('/', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const body = settlementBodySchema.parse(req.body)

  const created = await db.transaction(async (tx) => {
    const members = await tripMemberIds(tx, tripId)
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

settlementsRouter.delete('/:settlementId', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const settlementId = uuidOr404(req.params.settlementId)
  const deleted = await db
    .delete(settlements)
    .where(and(eq(settlements.id, settlementId), eq(settlements.tripId, tripId)))
    .returning({ id: settlements.id })
  if (deleted.length === 0) throw notFound()
  void publishToTrip(tripId, {
    type: 'settlement:delete',
    tripId,
    origin: origin(req),
    settlementId,
  })
  res.status(204).end()
})
