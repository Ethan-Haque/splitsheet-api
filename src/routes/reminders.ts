/**
 * Settle-up helpers: how each member wants to be paid, and "you owe me"
 * reminders. Neither touches the money: they read balances, never write them.
 */
import { and, desc, eq, gt, isNotNull } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { computeBalances } from '../balances.js'
import { db } from '../db/index.js'
import { paymentReminders, tripMembers, trips, users } from '../db/schema.js'
import { ApiError, validationError } from '../errors.js'
import { currentTripMember, currentUser } from '../auth/middleware.js'
import { appLink, sendMail } from '../mail/index.js'
import { paymentReminderMail } from '../mail/templates.js'
import { loadTripJson } from '../serialize.js'
import { amountToCents } from '../validation.js'

/** One reminder per pair per this long. */
export const REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000

/** Below this, a balance counts as settled (cents of float drift). */
const SETTLED = 0.01

export const remindersRouter: Router = Router({ mergeParams: true })

/**
 * Pay info of every linked member who has set some, and when the caller last
 * reminded each member (within the cooldown), keyed by member id.
 */
remindersRouter.get('/settle-info', async (req, res) => {
  const member = currentTripMember(req)
  const payRows = await db
    .select({ memberId: tripMembers.id, payInfo: users.payInfo })
    .from(tripMembers)
    .innerJoin(users, eq(users.id, tripMembers.userId))
    .where(and(eq(tripMembers.tripId, member.tripId), isNotNull(users.payInfo)))
  const since = new Date(Date.now() - REMINDER_COOLDOWN_MS)
  const sent = await db
    .select({ toMember: paymentReminders.toMember, createdAt: paymentReminders.createdAt })
    .from(paymentReminders)
    .where(
      and(
        eq(paymentReminders.tripId, member.tripId),
        eq(paymentReminders.fromMember, member.id),
        gt(paymentReminders.createdAt, since),
      ),
    )
    .orderBy(desc(paymentReminders.createdAt))
  const reminded: Record<string, string> = {}
  for (const r of sent) reminded[r.toMember] ??= r.createdAt.toISOString()
  res.json({
    payInfo: Object.fromEntries(payRows.map((r) => [r.memberId, r.payInfo])),
    reminded,
  })
})

const reminderSchema = z.object({
  toMemberId: z.string().uuid('Unknown member'),
  amount: z.number().finite().positive().max(10_000_000),
})

remindersRouter.post('/reminders', async (req, res) => {
  const member = currentTripMember(req)
  const body = reminderSchema.parse(req.body)
  if (body.toMemberId === member.id) {
    throw validationError({ toMemberId: 'You can’t remind yourself' })
  }
  const amountCents = amountToCents(body.amount, 'amount')

  const [target] = await db
    .select({
      id: tripMembers.id,
      userId: tripMembers.userId,
      email: users.email,
      displayName: users.displayName,
      verified: users.emailVerifiedAt,
    })
    .from(tripMembers)
    .leftJoin(users, eq(users.id, tripMembers.userId))
    .where(and(eq(tripMembers.id, body.toMemberId), eq(tripMembers.tripId, member.tripId)))
  if (!target) throw validationError({ toMemberId: 'Not a member of this trip' })
  if (!target.userId || !target.email || !target.verified) {
    throw new ApiError(409, 'They don’t have a Splitsheet account to email yet', undefined, 'no_account')
  }

  const trip = await loadTripJson(db, member.tripId)
  const balances = computeBalances(trip)
  if ((balances[member.id] ?? 0) < SETTLED || (balances[target.id] ?? 0) > -SETTLED) {
    throw new ApiError(409, 'They don’t owe you anything right now', undefined, 'not_owed')
  }

  const [last] = await db
    .select({ createdAt: paymentReminders.createdAt })
    .from(paymentReminders)
    .where(
      and(
        eq(paymentReminders.tripId, member.tripId),
        eq(paymentReminders.fromMember, member.id),
        eq(paymentReminders.toMember, target.id),
      ),
    )
    .orderBy(desc(paymentReminders.createdAt))
    .limit(1)
  const wait = last ? last.createdAt.getTime() + REMINDER_COOLDOWN_MS - Date.now() : 0
  if (wait > 0) {
    res.setHeader('Retry-After', String(Math.ceil(wait / 1000)))
    throw new ApiError(429, 'You already reminded them today', undefined, 'reminder_cooldown')
  }

  const [row] = await db
    .insert(paymentReminders)
    .values({ tripId: member.tripId, fromMember: member.id, toMember: target.id, amountCents })
    .returning({ createdAt: paymentReminders.createdAt })

  const [tripRow] = await db
    .select({ name: trips.name, currencyCode: trips.currencyCode })
    .from(trips)
    .where(eq(trips.id, member.tripId))
  const [me] = await db
    .select({ payInfo: users.payInfo })
    .from(users)
    .where(eq(users.id, currentUser(req).id))
  const amountText = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: tripRow!.currencyCode,
  }).format(amountCents / 100)
  sendMail(
    { email: target.email, name: target.displayName ?? target.email },
    paymentReminderMail(
      member.name,
      tripRow!.name,
      amountText,
      me?.payInfo ?? null,
      appLink(`/trips/${member.tripId}`),
    ),
    'payment-reminder',
  )
  res.status(201).json({ toMemberId: target.id, remindedAt: row!.createdAt.toISOString() })
})
