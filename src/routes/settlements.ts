import { and, eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { actorOf, recordChange } from '../activity.js'
import type { SettlementStatus } from '../constants.js'
import { db } from '../db/index.js'
import { settlements } from '../db/schema.js'
import { ApiError, notFound, validationError } from '../errors.js'
import { currentTripMember, requireRole, uuidOr404 } from '../auth/middleware.js'
import { settlementSnap, lockTrip, rowChange } from '../history.js'
import { settlementJson } from '../serialize.js'
import { origin, publishToTrip } from '../realtime/registry.js'
import {
  amountSchema,
  amountToCents,
  assertMember,
  dateSchema,
  tripMemberInfo,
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

type MemberInfo = Awaited<ReturnType<typeof tripMemberInfo>>

/**
 * Status of a payment just recorded (or materially changed) by `actorId`.
 * The payee confirms it, unless there is nobody to ask: they recorded it
 * themselves, or they are a ghost with no account to confirm from.
 */
function initialStatus(
  actorId: string,
  payeeId: string,
  members: MemberInfo,
): { status: SettlementStatus; confirmedAt: Date | null } {
  const selfReported = actorId === payeeId
  const ghostPayee = members.get(payeeId)?.userId == null
  return selfReported || ghostPayee
    ? { status: 'confirmed', confirmedAt: new Date() }
    : { status: 'pending', confirmedAt: null }
}

export const settlementsRouter: Router = Router({ mergeParams: true })

settlementsRouter.post('/', requireRole('editor'), async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const body = settlementBodySchema.parse(req.body)

  const created = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const info = await tripMemberInfo(tx, tripId)
    const members = new Set(info.keys())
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
        recordedBy: member.id,
        ...initialStatus(member.id, body.to, info),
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
        fromName: info.get(body.from)!.name,
        targetName: info.get(body.to)!.name,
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

settlementsRouter.patch('/:settlementId', requireRole('editor'), async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const settlementId = uuidOr404(req.params.settlementId as string)
  const body = settlementPatchSchema.parse(req.body)

  const updated = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const [existing] = await tx
      .select()
      .from(settlements)
      .where(and(eq(settlements.id, settlementId), eq(settlements.tripId, tripId)))
    if (!existing) throw notFound()

    const info = await tripMemberInfo(tx, tripId)
    const members = new Set(info.keys())
    if (body.from !== undefined) assertMember(members, body.from, 'from')
    if (body.to !== undefined) assertMember(members, body.to, 'to')
    // Validate the merged result so a partial patch can't create from === to.
    const from = body.from ?? existing.fromMember
    const to = body.to ?? existing.toMember
    if (from === to) {
      throw validationError({ to: 'Cannot settle with the same person' })
    }
    const amountCents =
      body.amount !== undefined ? amountToCents(body.amount, 'amount') : existing.amountCents
    const date = body.date ?? existing.date

    // What the payee confirmed (who, how much, when) changed: ask them again.
    // A note-only edit leaves the confirmation (or dispute) standing.
    const material =
      from !== existing.fromMember ||
      to !== existing.toMember ||
      amountCents !== existing.amountCents ||
      date !== existing.date

    const [row] = await tx
      .update(settlements)
      .set({
        fromMember: from,
        toMember: to,
        date,
        amountCents,
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(material ? initialStatus(member.id, to, info) : {}),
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
        fromName: info.get(from)!.name,
        targetName: info.get(to)!.name,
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

/**
 * The payee's answer to a recorded payment. Open to every role: being paid
 * does not depend on edit rights, and a viewer can be the one owed money.
 * Confirm works on a pending or disputed payment, dispute on a pending or
 * confirmed one; repeating the current status changes nothing.
 */
for (const [path, status] of [
  ['confirm', 'confirmed'],
  ['dispute', 'disputed'],
] as const) {
  settlementsRouter.post(`/:settlementId/${path}`, async (req, res) => {
    const member = currentTripMember(req)
    const tripId = member.tripId
    const settlementId = uuidOr404(req.params.settlementId)

    const result = await db.transaction(async (tx) => {
      await lockTrip(tx, tripId)
      const [existing] = await tx
        .select()
        .from(settlements)
        .where(and(eq(settlements.id, settlementId), eq(settlements.tripId, tripId)))
      if (!existing) throw notFound()
      if (existing.toMember !== member.id) {
        throw new ApiError(403, `Only the person who was paid can ${path} this payment`)
      }
      if (existing.status === status) return { json: settlementJson(existing), changed: false }

      const [row] = await tx
        .update(settlements)
        .set({ status, confirmedAt: status === 'confirmed' ? new Date() : null })
        .where(eq(settlements.id, settlementId))
        .returning()
      const info = await tripMemberInfo(tx, tripId)
      await recordChange(tx, {
        tripId,
        actor: actorOf(member),
        type: status === 'confirmed' ? 'settlement.confirmed' : 'settlement.disputed',
        refId: settlementId,
        changes: [
          rowChange('settlement', settlementId, settlementSnap(existing), settlementSnap(row!)),
        ],
        payload: {
          ...(row!.note ? { description: row!.note } : {}),
          amountCents: row!.amountCents,
          fromName: info.get(row!.fromMember)?.name ?? 'Someone',
          targetName: info.get(row!.toMember)?.name ?? 'Someone',
        },
      })
      return { json: settlementJson(row!), changed: true }
    })
    if (result.changed) {
      void publishToTrip(tripId, {
        type: 'settlement:upsert',
        tripId,
        origin: origin(req),
        settlement: result.json,
      })
    }
    res.json(result.json)
  })
}

settlementsRouter.delete('/:settlementId', requireRole('editor'), async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const settlementId = uuidOr404(req.params.settlementId as string)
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
