import { randomBytes } from 'node:crypto'
import { and, count, desc, eq, gt, inArray, isNull, or } from 'drizzle-orm'
import { Router, type RequestHandler } from 'express'
import { z } from 'zod'
import { activityItemJson, actorOf, recordChange } from '../activity.js'
import {
  CATEGORIES,
  COVER_GRADIENTS,
  CURRENCY_CODES,
  TRIP_STATUSES,
  dollarsToCents,
} from '../constants.js'
import { db } from '../db/index.js'
import {
  activityLog,
  charges,
  expenses,
  settlements,
  tripInvites,
  tripMembers,
  trips,
  users,
} from '../db/schema.js'
import { ApiError, notFound, validationError } from '../errors.js'
import { currentTripMember, currentUser, requireRole, withTripMember } from '../auth/middleware.js'
import { lockTrip, receiptUrlsIn, rowChange, tripSnap, type RowChange } from '../history.js'
import { loadTripJson, loadTripSummariesJson, loadUserTripsJson } from '../serialize.js'
import { origin, publishToTrip, sendToUser } from '../realtime/registry.js'
import { RECEIPT_URL_PREFIX, receiptUpload, unlinkReceipts } from '../storage.js'
import { appLink, sendMail } from '../mail/index.js'
import { addedToTripMail, tripInviteMail } from '../mail/templates.js'
import {
  inviteEmailLimiter,
  receiptScanLimiter,
  receiptUploadLimiter,
} from '../middleware/rate-limit.js'
import { scanReceipt } from '../vision.js'
import { clearTripPresence, presenceRouter } from '../realtime/presence.js'
import { colorSchema, dateSchema, nameSchema } from '../validation.js'
import { parseLimit } from './activity.js'
import { chargesRouter } from './charges.js'
import { commentsRouter, expenseCommentsRouter } from './comments.js'
import { expensesRouter } from './expenses.js'
import { historyRouter } from './history.js'
import { settlementsRouter } from './settlements.js'
import { friendIdsOf } from './friends.js'
import { remindersRouter } from './reminders.js'
import { membersRouter, nextColor } from './members.js'

const tripNameSchema = z.string().trim().min(1, 'Name is required').max(200)

const currencyCodeSchema = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Use an ISO 4217 code like USD')
  .refine((code) => CURRENCY_CODES.includes(code), 'Unsupported currency')

/** Members addable at creation time; the creator's own row makes up the 50th. */
const MAX_INITIAL_MEMBERS = 49

// A guardrail well above any real trip, so a fat-fingered amount 400s.
const budgetSchema = z
  .number({ invalid_type_error: 'Budget must be a number' })
  .finite('Budget must be a number')
  .positive('Budget must be greater than zero')
  .max(1_000_000_000, 'Budget is too large')
const categoryBudgetsSchema = z.record(z.enum(CATEGORIES), budgetSchema)

/** Dollars → stored { category: cents }; drops non-positive caps, null if empty. */
function categoryBudgetCents(caps: Partial<Record<string, number>>): Record<string, number> | null {
  const out: Record<string, number> = {}
  for (const [category, dollars] of Object.entries(caps)) {
    if (dollars && dollars > 0) out[category] = dollarsToCents(dollars)
  }
  return Object.keys(out).length > 0 ? out : null
}

const createTripSchema = z.object({
  name: tripNameSchema,
  location: z.string().trim().max(200).optional(),
  startDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
  status: z.enum(TRIP_STATUSES).optional(),
  cover: z.enum(COVER_GRADIENTS, { message: 'Unknown cover' }).optional(),
  currencyCode: currencyCodeSchema.optional(),
  budget: budgetSchema.optional(),
  categoryBudgets: categoryBudgetsSchema.optional(),
  ghostMembers: z
    .array(z.object({ name: nameSchema, color: colorSchema.optional() }))
    .max(MAX_INITIAL_MEMBERS)
    .optional(),
  // Friends of the creator, added as linked members alongside the ghosts.
  memberUserIds: z.array(z.string().uuid()).max(MAX_INITIAL_MEMBERS).optional(),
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
    // Nullable to clear the budget; categoryBudgets replaces the whole map.
    budget: budgetSchema.nullable(),
    categoryBudgets: categoryBudgetsSchema,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Provide at least one field to update',
  })

export const tripsRouter: Router = Router()

/** ?view=summary returns slim dashboard rows instead of full hydration. */
tripsRouter.get('/', async (req, res) => {
  const userId = currentUser(req).id
  if (req.query.view === 'summary') {
    res.json(await loadTripSummariesJson(userId))
    return
  }
  res.json(await loadUserTripsJson(userId))
})

tripsRouter.post('/', async (req, res) => {
  const user = currentUser(req)
  const body = createTripSchema.parse(req.body)
  const today = new Date().toISOString().slice(0, 10)

  const memberUserIds = body.memberUserIds ?? []
  let linkedMembers: { id: string; email: string; displayName: string }[] = []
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
      .select({ id: users.id, email: users.email, displayName: users.displayName })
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
        budgetCents: body.budget ? dollarsToCents(body.budget) : null,
        categoryBudgets: body.categoryBudgets ? categoryBudgetCents(body.categoryBudgets) : null,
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
          role: 'editor' as const,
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
          role: 'editor' as const,
        })),
      )
    }
    // The earliest point history can restore to: an empty sheet.
    await recordChange(tx, {
      tripId: trip!.id,
      actor: { userId: user.id, name: user.displayName, color: 1 },
      type: 'trip.created',
      payload: { description: trip!.name },
      changes: [],
    })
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
    sendMail(
      { email: friend.email, name: friend.displayName },
      addedToTripMail(user.displayName, created.name, appLink(`/trips/${created.id}`)),
      'added-to-trip',
    )
  }
  res.status(201).json(created)
})

/** Everything under /:tripId requires membership (404 for non-members). */
const tripRouter: Router = Router({ mergeParams: true })
tripsRouter.use('/:tripId', withTripMember, tripRouter)

/**
 * Single trip, fully hydrated. Pass ?since=<updatedAt from a previous
 * response> to poll: an unmodified trip returns `{ unchanged: true }` instead
 * of the full payload.
 */
tripRouter.get('/', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const since = typeof req.query.since === 'string' ? new Date(req.query.since) : null
  if (since && !Number.isNaN(since.getTime())) {
    const [row] = await db
      .select({ updatedAt: trips.updatedAt })
      .from(trips)
      .where(eq(trips.id, tripId))
    if (row && row.updatedAt.getTime() <= since.getTime()) {
      res.json({ unchanged: true, updatedAt: row.updatedAt.toISOString() })
      return
    }
  }
  res.json(await loadTripJson(db, tripId))
})

/** This trip's activity feed, newest first. */
tripRouter.get('/activity', async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const limit = parseLimit(req.query.limit, 50, 200)
  const rows = await db
    .select({
      id: activityLog.id,
      tripId: activityLog.tripId,
      actorUserId: activityLog.actorUserId,
      actorName: activityLog.actorName,
      actorColor: activityLog.actorColor,
      type: activityLog.type,
      refId: activityLog.refId,
      payload: activityLog.payload,
      createdAt: activityLog.createdAt,
      tripName: trips.name,
    })
    .from(activityLog)
    .innerJoin(trips, eq(trips.id, activityLog.tripId))
    .where(eq(activityLog.tripId, tripId))
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
    .limit(limit)
  res.json({ items: rows.map(activityItemJson) })
})

tripRouter.patch('/', requireRole('owner'), async (req, res) => {
  const member = currentTripMember(req)
  const tripId = member.tripId
  const body = patchTripSchema.parse(req.body)
  await db.transaction(async (tx) => {
    await lockTrip(tx, tripId)
    const [before] = await tx.select().from(trips).where(eq(trips.id, tripId))
    const [after] = await tx
      .update(trips)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.location !== undefined ? { location: body.location } : {}),
        ...(body.startDate !== undefined ? { startDate: body.startDate } : {}),
        ...(body.endDate !== undefined ? { endDate: body.endDate } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.currencyCode !== undefined ? { currencyCode: body.currencyCode } : {}),
        ...(body.cover !== undefined ? { coverIndex: COVER_GRADIENTS.indexOf(body.cover) } : {}),
        ...(body.budget !== undefined
          ? { budgetCents: body.budget === null ? null : dollarsToCents(body.budget) }
          : {}),
        ...(body.categoryBudgets !== undefined
          ? { categoryBudgets: categoryBudgetCents(body.categoryBudgets) }
          : {}),
      })
      .where(eq(trips.id, tripId))
      .returning()
    await recordChange(tx, {
      tripId,
      actor: actorOf(member),
      type: 'trip.updated',
      payload: { description: after!.name },
      changes: [rowChange('trip', tripId, tripSnap(before!), tripSnap(after!))],
    })
  })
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
  const receiptUrls = await db.transaction(async (tx) => {
    const tripId = member.tripId
    // Deleted and replaced receipts stay on disk for undo; history is the
    // only record of them, and it goes with the trip.
    const history = await tx
      .select({ changes: activityLog.changes })
      .from(activityLog)
      .where(eq(activityLog.tripId, tripId))
    const historicalReceipts = history.flatMap((h) =>
      receiptUrlsIn(h.changes as RowChange[] | null),
    )
    await tx.delete(charges).where(eq(charges.tripId, tripId))
    await tx.delete(settlements).where(eq(settlements.tripId, tripId))
    // Returning the receipt paths is what makes the files collectable: once
    // the rows are gone nothing else records where the images live.
    const deletedExpenses = await tx
      .delete(expenses)
      .where(eq(expenses.tripId, tripId))
      .returning({ receiptUrl: expenses.receiptUrl }) // cascades participants
    await tx.delete(tripInvites).where(eq(tripInvites.tripId, tripId))
    await tx.delete(tripMembers).where(eq(tripMembers.tripId, tripId))
    await tx.delete(trips).where(eq(trips.id, tripId))
    return [...new Set([...deletedExpenses.map((e) => e.receiptUrl), ...historicalReceipts])]
  })
  await unlinkReceipts(receiptUrls)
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
    role: z.enum(['editor', 'viewer']).optional(),
    // Also email the link here. The code still comes back for copy-paste.
    email: z.string().trim().toLowerCase().email('Enter a valid email').max(254).optional(),
  })
  .optional()

/** Spends the invite-email budget only on requests that actually send mail. */
const limitIfEmailing: RequestHandler = (req, res, next) => {
  const body = req.body as { email?: unknown } | undefined
  if (body?.email === undefined) {
    next()
    return
  }
  void inviteEmailLimiter(req, res, next)
}

async function emailInvite(
  tripId: string,
  inviterName: string,
  email: string,
  code: string,
): Promise<void> {
  const [trip] = await db.select({ name: trips.name }).from(trips).where(eq(trips.id, tripId))
  sendMail({ email }, tripInviteMail(inviterName, trip!.name, appLink(`/join/${code}`)), 'invite')
}

/**
 * The owner mints join codes, optionally emailing one. Plain links default to
 * view-only so a leaked link can't be used to edit; claim links stand in for
 * someone already on the sheet, so they default to editor. A ghost has at most
 * one live claim link: minting a new one revokes the last.
 */
tripRouter.post('/invites', requireRole('owner'), limitIfEmailing, async (req, res) => {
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
  const invite = await db.transaction(async (tx) => {
    if (body.claimMemberId) {
      await tx
        .update(tripInvites)
        .set({ revokedAt: new Date() })
        .where(
          and(eq(tripInvites.claimMemberId, body.claimMemberId), isNull(tripInvites.revokedAt)),
        )
    }
    const [row] = await tx
      .insert(tripInvites)
      .values({
        tripId: member.tripId,
        code: randomBytes(16).toString('base64url'),
        createdBy: user.id,
        expiresAt,
        claimMemberId: body.claimMemberId ?? null,
        role: body.role ?? (body.claimMemberId ? 'editor' : 'viewer'),
        email: body.email ?? null,
      })
      .returning()
    return row
  })
  if (body.email) await emailInvite(member.tripId, user.displayName, body.email, invite!.code)
  res.status(201).json({
    code: invite!.code,
    expiresAt: invite!.expiresAt,
    role: invite!.role,
    email: invite!.email,
    claimMemberId: invite!.claimMemberId,
  })
})

tripRouter.post(
  '/invites/:code/resend',
  requireRole('owner'),
  inviteEmailLimiter,
  async (req, res) => {
    const tripId = currentTripMember(req).tripId
    const [invite] = await db
      .select({ code: tripInvites.code, email: tripInvites.email })
      .from(tripInvites)
      .where(
        and(
          eq(tripInvites.code, req.params.code as string),
          eq(tripInvites.tripId, tripId),
          isNull(tripInvites.revokedAt),
          or(isNull(tripInvites.expiresAt), gt(tripInvites.expiresAt, new Date())),
        ),
      )
    if (!invite) throw notFound()
    if (!invite.email) throw new ApiError(400, 'This link was never emailed')
    await emailInvite(tripId, currentUser(req).displayName, invite.email, invite.code)
    res.status(204).end()
  },
)

/** Links that still work: not revoked and not expired, newest first. */
tripRouter.get('/invites', requireRole('owner'), async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const rows = await db
    .select({
      code: tripInvites.code,
      role: tripInvites.role,
      email: tripInvites.email,
      expiresAt: tripInvites.expiresAt,
      createdAt: tripInvites.createdAt,
      claimMemberId: tripInvites.claimMemberId,
      claimName: tripMembers.name,
    })
    .from(tripInvites)
    .leftJoin(tripMembers, eq(tripMembers.id, tripInvites.claimMemberId))
    .where(
      and(
        eq(tripInvites.tripId, tripId),
        isNull(tripInvites.revokedAt),
        or(isNull(tripInvites.expiresAt), gt(tripInvites.expiresAt, new Date())),
      ),
    )
    .orderBy(desc(tripInvites.createdAt))
  res.json({
    items: rows.map((r) => ({
      code: r.code,
      role: r.role,
      email: r.email,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
      // Claiming, removing or re-inviting a ghost revokes its links, so a
      // live claim link always points at a ghost still waiting to be claimed.
      claimMemberId: r.claimMemberId,
      claimName: r.claimName,
    })),
  })
})

tripRouter.delete('/invites/:code', requireRole('owner'), async (req, res) => {
  const tripId = currentTripMember(req).tripId
  const code = req.params.code as string
  const [revoked] = await db
    .update(tripInvites)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(tripInvites.code, code),
        eq(tripInvites.tripId, tripId),
        isNull(tripInvites.revokedAt),
      ),
    )
    .returning({ id: tripInvites.id })
  if (!revoked) throw notFound()
  res.status(204).end()
})

/** Uploads a receipt image and returns its path; membership is enforced by
    withTripMember above. The path is stored on an expense via the normal
    expense create/patch routes. */
tripRouter.post(
  '/receipts',
  requireRole('editor'),
  receiptUploadLimiter,
  receiptUpload,
  (req, res) => {
    if (!req.file) {
      throw validationError({ file: 'Choose a JPEG, PNG, or WebP image' })
    }
    res.status(201).json({ url: `${RECEIPT_URL_PREFIX}${req.file.filename}` })
  },
)

const scanBodySchema = z.object({
  url: z.string().regex(/^\/uploads\/receipts\/[A-Za-z0-9._-]+$/, 'Invalid receipt'),
})

// Reads an uploaded receipt into draft bill lines. Nothing is saved: the
// client puts the result in its Items form for the user to check and assign.
tripRouter.post('/receipts/scan', requireRole('editor'), receiptScanLimiter, async (req, res) => {
  const { url } = scanBodySchema.parse(req.body)
  res.json(await scanReceipt(url))
})

tripRouter.use('/presence', presenceRouter)
tripRouter.use('/history', historyRouter)
tripRouter.use('/members', membersRouter)
// Comment routes before the expenses mount so /expenses/:id/comments resolves
// to its own router rather than falling through the expense handlers.
tripRouter.use('/expenses/:expenseId/comments', expenseCommentsRouter)
tripRouter.use('/comments', commentsRouter)
tripRouter.use('/expenses', expensesRouter)
tripRouter.use('/charges', chargesRouter)
tripRouter.use('/settlements', settlementsRouter)
tripRouter.use('/', remindersRouter)
