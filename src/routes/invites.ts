import { and, count, eq, isNull } from 'drizzle-orm'
import { Router } from 'express'
import { recordChange } from '../activity.js'
import { db } from '../db/index.js'
import { tripInvites, tripMembers, trips } from '../db/schema.js'
import { notFound } from '../errors.js'
import { currentUser, requireUser } from '../auth/middleware.js'
import { loadTripJson } from '../serialize.js'
import { origin, publishToTrip } from '../realtime/registry.js'
import { nextColor } from './members.js'

export const invitesRouter: Router = Router()

// Missing, expired, and malformed codes all 404 identically so the response
// never reveals whether a code ever existed.
function validCode(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 100) throw notFound()
  return raw
}

/**
 * Public preview for invite links: just enough to render "You've been invited
 * to join {trip}" before the recipient signs in. Deliberately omits the trip
 * id and everything else about the trip.
 */
invitesRouter.get('/:code', async (req, res) => {
  const code = validCode(req.params.code)

  const [invite] = await db
    .select({ tripName: trips.name, expiresAt: tripInvites.expiresAt })
    .from(tripInvites)
    .innerJoin(trips, eq(trips.id, tripInvites.tripId))
    .where(eq(tripInvites.code, code))
  if (!invite) throw notFound()
  if (invite.expiresAt && invite.expiresAt.getTime() <= Date.now()) throw notFound()

  res.json({ tripName: invite.tripName, expiresAt: invite.expiresAt })
})

/**
 * Joins the invite's trip. If the invite targets a ghost member that is still
 * unclaimed, the accepting user claims that row so its expense history
 * attaches to them; otherwise they are added as a new member.
 */
invitesRouter.post('/:code/accept', requireUser, async (req, res) => {
  const user = currentUser(req)
  const code = validCode(req.params.code)

  const [invite] = await db.select().from(tripInvites).where(eq(tripInvites.code, code))
  if (!invite) throw notFound()
  if (invite.expiresAt && invite.expiresAt.getTime() <= Date.now()) throw notFound()

  const trip = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: tripMembers.id })
      .from(tripMembers)
      .where(
        and(eq(tripMembers.tripId, invite.tripId), eq(tripMembers.userId, user.id)),
      )
    // Accepting is idempotent: re-opening a link you already redeemed just
    // returns the trip, and an existing member who opens someone else's claim
    // link never steals the ghost row.
    if (existing) return loadTripJson(tx, invite.tripId)

    let memberColor: number | null = null
    if (invite.claimMemberId) {
      // Guarded update: only claims while the row is still a ghost, so a
      // concurrent accept cannot steal an already-claimed member. The ghost's
      // placeholder name (often an email) gives way to the account's name.
      const [updated] = await tx
        .update(tripMembers)
        .set({ userId: user.id, name: user.displayName })
        .where(
          and(eq(tripMembers.id, invite.claimMemberId), isNull(tripMembers.userId)),
        )
        .returning({ id: tripMembers.id, color: tripMembers.color })
      memberColor = updated?.color ?? null
    }
    if (memberColor === null) {
      const [{ value: memberCount }] = (await tx
        .select({ value: count() })
        .from(tripMembers)
        .where(eq(tripMembers.tripId, invite.tripId))) as [{ value: number }]
      memberColor = nextColor(memberCount)
      await tx.insert(tripMembers).values({
        tripId: invite.tripId,
        userId: user.id,
        name: user.displayName,
        color: memberColor,
        role: 'member',
      })
    }
    // The membership set changed (claim or insert), so other members' polls
    // must pick it up. The idempotent early return above deliberately skips this.
    await recordChange(tx, {
      tripId: invite.tripId,
      actor: { userId: user.id, name: user.displayName, color: memberColor },
      type: 'member.joined',
    })
    return loadTripJson(tx, invite.tripId)
  })
  // Existing members see the join (or ghost claim); the joiner's own client
  // already gets the trip from this response and drops the echo.
  void publishToTrip(invite.tripId, {
    type: 'trip:snapshot',
    tripId: invite.tripId,
    origin: origin(req),
    trip,
  })
  res.json(trip)
})
