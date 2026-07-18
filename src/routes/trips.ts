import { randomBytes } from 'node:crypto'
import { and, count, eq, inArray, isNull } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { COVER_GRADIENTS, CURRENCY_CODES, TRIP_STATUSES } from '../constants.js'
import { db } from '../db/index.js'
import {
  charges,
  expenses,
  settlements,
  tripInvites,
  tripMembers,
  trips,
  users,
} from '../db/schema.js'
import { ApiError, validationError } from '../errors.js'
import {
  currentTripMember,
  currentUser,
  withTripMember,
} from '../auth/middleware.js'
import { loadTripJson, loadUserTripsJson } from '../serialize.js'
import { origin, publishToTrip, sendToUser } from '../realtime/registry.js'
import { clearTripPresence, presenceRouter } from '../realtime/presence.js'
import { colorSchema, dateSchema, nameSchema } from '../validation.js'
import { chargesRouter } from './charges.js'
import { expensesRouter } from './expenses.js'
import { settlementsRouter } from './settlements.js'
import { friendIdsOf } from './friends.js'
import { membersRouter, nextColor } from './members.js'

const tripNameSchema = z.string().trim().min(1, 'Name is required').max(200)

const currencyCodeSchema = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Use an ISO 4217 code like USD')
  .refine((code) => CURRENCY_CODES.includes(code), 'Unsupported currency')

const createTripSchema = z.object({
  name: tripNameSchema,
  location: z.string().trim().max(200).optional(),
  startDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
  status: z.enum(TRIP_STATUSES).optional(),
  cover: z.enum(COVER_GRADIENTS, { message: 'Unknown cover' }).optional(),
  currencyCode: currencyCodeSchema.optional(),
  ghostMembers: z
    .array(z.object({ name: nameSchema, color: colorSchema.optional() }))
    .max(49)
    .optional(),
  // Friends of the creator, added as linked members alongside the ghosts.
  memberUserIds: z.array(z.string().uuid()).max(49).optional(),
})

const patchTripSchema = z
  .object({
    name: tripNameSchema,
    location: z.string().trim().max(200),
    startDate: dateSchema,
    endDate: dateSchema,
    status: z.enum(TRIP_STATUSES),
    cover: z.enum(COVER_GRADIENTS, { message: 'Unknown cover' }),
    currencyCode: currencyCodeSchema,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Provide at least one field to update',
  })

export const tripsRouter: Router = Router()

tripsRouter.get('/', async (req, res) => {
  res.json(await loadUserTripsJson(currentUser(req).id))
})

tripsRouter.post('/', async (req, res) => {
  const user = currentUser(req)
  const body = createTripSchema.parse(req.body)
  const today = new Date().toISOString().slice(0, 10)

  const memberUserIds = body.memberUserIds ?? []
  let linkedMembers: { id: string; displayName: string }[] = []
  if (memberUserIds.length > 0) {
    if (memberUserIds.includes(user.id)) {
      throw validationError({ memberUserIds: 'You are already on the trip' })
    }
    if (new Set(memberUserIds).size !== memberUserIds.length) {
      throw validationError({ memberUserIds: 'Duplicate members' })
    }
    const friends = await friendIdsOf(db, user.id)
    if (memberUserIds.some((id) => !friends.has(id))) {
      throw validationError({
        memberUserIds: 'Everyone added must be in your friends list',
      })
    }
    linkedMembers = await db
      .select({ id: users.id, displayName: users.displayName })
      .from(users)
      .where(inArray(users.id, memberUserIds))
  }

  const created = await db.transaction(async (tx) => {
    const [{ value: tripCount }] = (await tx
      .select({ value: count() })
      .from(tripMembers)
      .where(eq(tripMembers.userId, user.id))) as [{ value: number }]

    const [trip] = await tx
      .insert(trips)
      .values({
        name: body.name,
        location: body.location ?? '',
        startDate: body.startDate ?? today,
        endDate: body.endDate ?? body.startDate ?? today,
        status: body.status ?? 'upcoming',
        coverIndex: body.cover
          ? COVER_GRADIENTS.indexOf(body.cover)
          : tripCount % COVER_GRADIENTS.length,
        ...(body.currencyCode ? { currencyCode: body.currencyCode } : {}),
        createdBy: user.id,
      })
      .returning()

    await tx.insert(tripMembers).values({
      tripId: trip!.id,
      userId: user.id,
      name: user.displayName,
      color: 1,
      role: 'owner',
    })
    // Colors continue past the owner's color 1: linked friends first, ghosts after.
    if (linkedMembers.length > 0) {
      await tx.insert(tripMembers).values(
        linkedMembers.map((friend, i) => ({
          tripId: trip!.id,
          userId: friend.id,
          name: friend.displayName,
          color: nextColor(i + 1),
          role: 'member' as const,
        })),
      )
    }
    if (body.ghostMembers && body.ghostMembers.length > 0) {
      await tx.insert(tripMembers).values(
        body.ghostMembers.map((ghost, i) => ({
          tripId: trip!.id,
          userId: null,
          name: ghost.name,
          color: ghost.color ?? nextColor(linkedMembers.length + i + 1),
          role: 'member' as const,
        })),
      )
    }
    return loadTripJson(tx, trip!.id)
  })
  // Linked friends added at creation learn about the trip via a snapshot.
  for (const friend of linkedMembers) {
    sendToUser(friend.id, {
      type: 'trip:snapshot',
      tripId: created.id,
      origin: origin(req),
      trip: created,
    })
  }
  res.status(201).json(created)
})

/** Everything under /:tripId requires membership (404 for non-members). */
const tripRouter: Router = Router({ mergeParams: true })
tripsRouter.use('/:tripId', withTripMember, tripRouter)

tripRouter.patch('/', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const body = patchTripSchema.parse(req.body)
  await db
    .update(trips)
    .set({
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.location !== undefined ? { location: body.location } : {}),
      ...(body.startDate !== undefined ? { startDate: body.startDate } : {}),
      ...(body.endDate !== undefined ? { endDate: body.endDate } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.currencyCode !== undefined
        ? { currencyCode: body.currencyCode }
        : {}),
      ...(body.cover !== undefined
        ? { coverIndex: COVER_GRADIENTS.indexOf(body.cover) }
        : {}),
    })
    .where(eq(trips.id, tripId))
  const updated = await loadTripJson(db, tripId)
  void publishToTrip(tripId, {
    type: 'trip:snapshot',
    tripId,
    origin: origin(req),
    trip: updated,
  })
  res.json(updated)
})

tripRouter.delete('/', async (req, res) => {
  const member = currentTripMember(req)
  if (member.role !== 'owner') {
    throw new ApiError(403, 'Only the trip owner can delete a trip')
  }
  // Recipients must be captured before the members are deleted.
  const linkedUserIds = (
    await db
      .select({ userId: tripMembers.userId })
      .from(tripMembers)
      .where(eq(tripMembers.tripId, member.tripId))
  ).flatMap((m) => (m.userId ? [m.userId] : []))
  // Ordered deletes: expenses/charges reference members with ON DELETE
  // RESTRICT, so children go before members, members before the trip.
  await db.transaction(async (tx) => {
    const tripId = member.tripId
    await tx.delete(charges).where(eq(charges.tripId, tripId))
    await tx.delete(settlements).where(eq(settlements.tripId, tripId))
    await tx.delete(expenses).where(eq(expenses.tripId, tripId)) // cascades participants
    await tx.delete(tripInvites).where(eq(tripInvites.tripId, tripId))
    await tx.delete(tripMembers).where(eq(tripMembers.tripId, tripId))
    await tx.delete(trips).where(eq(trips.id, tripId))
  })
  clearTripPresence(member.tripId)
  for (const userId of linkedUserIds) {
    sendToUser(userId, { type: 'trip:delete', tripId: member.tripId, origin: origin(req) })
  }
  res.status(204).end()
})

const inviteBodySchema = z
  .object({
    expiresInDays: z.number().int().positive().max(365).optional(),
    claimMemberId: z.string().uuid('Unknown member').optional(),
  })
  .optional()

/** Any member can mint a join code; codes are copy-paste (no email sending). */
tripRouter.post('/invites', async (req, res) => {
  const member = currentTripMember(req)
  const user = currentUser(req)
  const body = inviteBodySchema.parse(req.body ?? {}) ?? {}

  if (body.claimMemberId) {
    const [ghost] = await db
      .select()
      .from(tripMembers)
      .where(
        and(
          eq(tripMembers.id, body.claimMemberId),
          eq(tripMembers.tripId, member.tripId),
          isNull(tripMembers.userId),
        ),
      )
    if (!ghost) {
      throw validationError({ claimMemberId: 'Not a ghost member of this trip' })
    }
  }

  const expiresAt = body.expiresInDays
    ? new Date(Date.now() + body.expiresInDays * 24 * 60 * 60 * 1000)
    : null
  const [invite] = await db
    .insert(tripInvites)
    .values({
      tripId: member.tripId,
      code: randomBytes(16).toString('base64url'),
      createdBy: user.id,
      expiresAt,
      claimMemberId: body.claimMemberId ?? null,
    })
    .returning()
  res.status(201).json({ code: invite!.code, expiresAt: invite!.expiresAt })
})

tripRouter.use('/presence', presenceRouter)
tripRouter.use('/members', membersRouter)
tripRouter.use('/expenses', expensesRouter)
tripRouter.use('/charges', chargesRouter)
tripRouter.use('/settlements', settlementsRouter)
