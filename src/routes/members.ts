import { and, eq, isNull, or } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db/index.js'
import {
  charges,
  expenseParticipants,
  expenses,
  settlements,
  tripInvites,
  tripMembers,
  trips,
  users,
} from '../db/schema.js'
import { actorOf, recordChange } from '../activity.js'
import { ApiError, isUniqueViolation, notFound, validationError } from '../errors.js'
import {
  currentTripMember,
  currentUser,
  hasRole,
  requireRole,
  uuidOr404,
} from '../auth/middleware.js'
import { lockTrip, memberSnap, rowChange } from '../history.js'
import { PALETTE_SIZE } from '../constants.js'
import { colorSchema, nameSchema } from '../validation.js'
import { appLink, sendMail } from '../mail/index.js'
import { addedToTripMail } from '../mail/templates.js'
import { loadTripJson, type PersonJson } from '../serialize.js'
import { origin, publishToTrip, sendToUser } from '../realtime/registry.js'
import { evictUserFromTrip } from '../realtime/presence.js'
import { friendIdsOf } from './friends.js'

const memberBodySchema = z
  .object({
    name: nameSchema.optional(),
    userId: z.string().uuid('Unknown user').optional(),
    color: colorSchema.optional(),
    // Only meaningful with userId: what the added account may do.
    role: z.enum(['editor', 'viewer']).optional(),
  })
  .refine((b) => (b.name !== undefined) !== (b.userId !== undefined), {
    message: 'Provide exactly one of name or userId',
  })

const rolePatchSchema = z.object({ role: z.enum(['editor', 'viewer']) })

function personJson(row: typeof tripMembers.$inferSelect): PersonJson {
  return { id: row.id, name: row.name, color: row.color, userId: row.userId, role: row.role }
}

/** Cycles through the palette by how many members the trip already has. */
export function nextColor(existingCount: number): number {
  return (existingCount % PALETTE_SIZE) + 1
}

/** The least-used palette color among `existing` (ties go to the lowest). */
export function leastUsedColor(existing: number[]): number {
  const counts = new Array<number>(PALETTE_SIZE).fill(0)
  for (const color of existing) {
    if (color >= 1 && color <= PALETTE_SIZE) counts[color - 1]!++
  }
  return counts.indexOf(Math.min(...counts)) + 1
}

export const membersRouter: Router = Router({ mergeParams: true })
membersRouter.use(requireRole('editor'))

/**
 * Adds a member: either a ghost by `name` (no linked account; claimable later
 * via an invite) or a linked member by `userId` (must be a friend of the
 * caller — member user ids are visible to the whole trip, and friendship is
 * what authorizes pulling someone in without an invite code).
 */
membersRouter.post('/', async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const body = memberBodySchema.parse(req.body)

  let name = body.name
  let target: { email: string; displayName: string } | undefined
  if (body.userId !== undefined) {
    // Pulling an account in grants access, which is the owner's call;
    // editors may still add placeholders to split with.
    if (!hasRole(member.role, 'owner')) {
      throw new ApiError(403, 'Only the trip owner can add people with an account')
    }
    const friends = await friendIdsOf(db, currentUser(req).id)
    if (!friends.has(body.userId)) {
      throw validationError({ userId: 'Not in your friends list' })
    }
    ;[target] = await db
      .select({ email: users.email, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, body.userId))
    if (!target) throw validationError({ userId: 'Unknown user' })
    name = target.displayName
  }

  let created
  try {
    created = await db.transaction(async (tx) => {
      await lockTrip(tx, tripId)
      if (body.userId !== undefined) {
        const [existing] = await tx
          .select({ id: tripMembers.id })
          .from(tripMembers)
          .where(and(eq(tripMembers.tripId, tripId), eq(tripMembers.userId, body.userId)))
        if (existing) throw new ApiError(409, 'Already a member of this trip')
      }
      const colors = await tx
        .select({ color: tripMembers.color })
        .from(tripMembers)
        .where(eq(tripMembers.tripId, tripId))
      const [inserted] = await tx
        .insert(tripMembers)
        .values({
          tripId,
          userId: body.userId ?? null,
          name: name!,
          color: body.color ?? leastUsedColor(colors.map((c) => c.color)),
          role: body.userId !== undefined ? (body.role ?? 'editor') : 'editor',
        })
        .returning()
      await recordChange(tx, {
        tripId,
        actor: actorOf(member),
        type: 'member.added',
        refId: inserted!.id,
        payload: { targetName: inserted!.name },
        changes: [rowChange('member', inserted!.id, null, memberSnap(inserted!))],
      })
      return inserted!
    })
  } catch (err) {
    // A concurrent add of the same user slips past the pre-check and lands on
    // the partial unique index instead.
    if (isUniqueViolation(err)) throw new ApiError(409, 'Already a member of this trip')
    throw err
  }
  const person = personJson(created)
  void publishToTrip(tripId, {
    type: 'member:upsert',
    tripId,
    origin: origin(req),
    person,
  })
  if (created.userId) {
    // The linked friend just gained a trip their client has never loaded;
    // a full snapshot is how new membership is delivered.
    void loadTripJson(db, tripId)
      .then((trip) => {
        sendToUser(created.userId!, {
          type: 'trip:snapshot',
          tripId,
          origin: origin(req),
          trip,
        })
      })
      .catch((err: unknown) => req.log.error({ err, tripId }, 'Failed to send trip snapshot'))
    const [trip] = await db.select({ name: trips.name }).from(trips).where(eq(trips.id, tripId))
    sendMail(
      { email: target!.email, name: target!.displayName },
      addedToTripMail(currentUser(req).displayName, trip!.name, appLink(`/trips/${tripId}`)),
      'added-to-trip',
    )
  }
  res.status(201).json(person)
})

membersRouter.patch('/:memberId', requireRole('owner'), async (req, res) => {
  const caller = currentTripMember(req)
  const tripId = caller.tripId
  const memberId = uuidOr404(req.params.memberId as string)
  const { role } = rolePatchSchema.parse(req.body)

  const updated = await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const [target] = await tx
      .select()
      .from(tripMembers)
      .where(and(eq(tripMembers.id, memberId), eq(tripMembers.tripId, tripId)))
    if (!target) throw notFound()
    if (target.role === 'owner') throw new ApiError(409, 'The owner’s role can’t be changed')
    if (!target.userId) {
      throw validationError({ role: 'Placeholders have no account to give access to' })
    }
    if (target.role === role) return target
    const [row] = await tx
      .update(tripMembers)
      .set({ role })
      .where(eq(tripMembers.id, memberId))
      .returning()
    await recordChange(tx, {
      tripId,
      actor: actorOf(caller),
      type: 'member.role_changed',
      refId: memberId,
      payload: { targetName: row!.name, role },
      changes: [rowChange('member', memberId, memberSnap(target), memberSnap(row!))],
    })
    return row!
  })
  const person = personJson(updated)
  // The member themselves is in the trip, so this also re-gates their UI.
  void publishToTrip(tripId, { type: 'member:upsert', tripId, origin: origin(req), person })
  res.json(person)
})

membersRouter.delete('/:memberId', requireRole('owner'), async (req, res) => {
  const caller = currentTripMember(req)
  const tripId = caller.tripId
  const memberId = uuidOr404(req.params.memberId as string)

  const [member] = await db
    .select()
    .from(tripMembers)
    .where(and(eq(tripMembers.id, memberId), eq(tripMembers.tripId, tripId)))
  if (!member) throw notFound()
  if (member.role === 'owner') {
    throw new ApiError(409, 'The trip owner cannot be removed')
  }

  const [paid, participating, charged, settled] = await Promise.all([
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
    db
      .select({ id: settlements.id })
      .from(settlements)
      .where(or(eq(settlements.fromMember, memberId), eq(settlements.toMember, memberId)))
      .limit(1),
  ])
  if (paid.length > 0 || participating.length > 0 || charged.length > 0 || settled.length > 0) {
    throw new ApiError(
      409,
      'This member is referenced by expenses, charges, or settlements and cannot be removed',
    )
  }

  await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    // Before the delete: the FK would null claimMemberId and leave each link
    // live as a plain join link with the claim's editor role.
    await tx
      .update(tripInvites)
      .set({ revokedAt: new Date() })
      .where(and(eq(tripInvites.claimMemberId, memberId), isNull(tripInvites.revokedAt)))
    await tx.delete(tripMembers).where(eq(tripMembers.id, memberId))
    await recordChange(tx, {
      tripId,
      actor: actorOf(caller),
      type: 'member.removed',
      refId: memberId,
      payload: { targetName: member.name },
      changes: [rowChange('member', memberId, memberSnap(member), null)],
    })
  })
  const event = {
    type: 'member:delete' as const,
    tripId,
    origin: origin(req),
    memberId,
    userId: member.userId,
  }
  // The removed user is no longer in the membership query, so tell them
  // directly — their client drops the trip on seeing its own userId.
  void publishToTrip(tripId, event)
  if (member.userId) {
    sendToUser(member.userId, event)
    evictUserFromTrip(tripId, member.userId)
  }
  res.status(204).end()
})
