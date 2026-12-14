import { and, asc, count, eq, isNull } from 'drizzle-orm'
import { lockTrip, memberSnap, rowChange } from '../history.js'
import { Router } from 'express'
import { recordChange } from '../activity.js'
import { COVER_GRADIENTS } from '../constants.js'
import { db } from '../db/index.js'
import { tripInvites, tripMembers, trips, users } from '../db/schema.js'
import { notFound } from '../errors.js'
import { currentUser, optionalUser, requireUser } from '../auth/middleware.js'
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

/** Revoked and expired codes are as dead as missing ones. */
function assertLive(invite: { expiresAt: Date | null; revokedAt: Date | null }): void {
  if (invite.revokedAt) throw notFound()
  if (invite.expiresAt && invite.expiresAt.getTime() <= Date.now()) throw notFound()
}

/** Avatars shown in the preview card; the rest fold into a "+N" chip. */
const PREVIEW_MEMBERS = 5

/** Given name only, so a preview never publishes anyone's full name. */
function firstName(name: string): string {
  return name.split(' ')[0] || name
}

/**
 * Ghost members are often named by email (see the accept handler below), and
 * the preview is public — so an address is reduced to its first character and
 * domain before it leaves the server.
 */
function maskName(name: string): string {
  const at = name.indexOf('@')
  if (at <= 0 || name.includes(' ')) return firstName(name)
  return `${name[0]}•••${name.slice(at)}`
}

/**
 * Public preview for invite links: enough to render a trip card so the
 * recipient can see what they're joining before signing in. Leaves out the
 * trip id, amounts, emails and account ids. A signed-in visitor also learns
 * whether an emailed invite was addressed to them, so the join page can say so
 * before they claim someone else's spot.
 */
invitesRouter.get('/:code', optionalUser, async (req, res) => {
  const code = validCode(req.params.code)

  const [invite] = await db
    .select({
      tripId: tripInvites.tripId,
      claimMemberId: tripInvites.claimMemberId,
      expiresAt: tripInvites.expiresAt,
      revokedAt: tripInvites.revokedAt,
      role: tripInvites.role,
      email: tripInvites.email,
      tripName: trips.name,
      location: trips.location,
      startDate: trips.startDate,
      endDate: trips.endDate,
      status: trips.status,
      coverIndex: trips.coverIndex,
      invitedBy: users.displayName,
    })
    .from(tripInvites)
    .innerJoin(trips, eq(trips.id, tripInvites.tripId))
    .innerJoin(users, eq(users.id, tripInvites.createdBy))
    .where(eq(tripInvites.code, code))
  if (!invite) throw notFound()
  assertLive(invite)

  const members = await db
    .select({ name: tripMembers.name, color: tripMembers.color })
    .from(tripMembers)
    .where(eq(tripMembers.tripId, invite.tripId))
    .orderBy(asc(tripMembers.createdAt))

  let claimName: string | null = null
  if (invite.claimMemberId) {
    const [claim] = await db
      .select({ name: tripMembers.name, userId: tripMembers.userId })
      .from(tripMembers)
      .where(eq(tripMembers.id, invite.claimMemberId))
    // A spot someone already took is a spent link, like accept treats it.
    if (!claim || claim.userId) throw notFound()
    claimName = maskName(claim.name)
  }

  res.json({
    tripName: invite.tripName,
    location: invite.location,
    startDate: invite.startDate,
    endDate: invite.endDate,
    status: invite.status,
    cover: COVER_GRADIENTS[invite.coverIndex],
    memberCount: members.length,
    // maskName, not firstName: any member row may still be an email-named ghost.
    members: members.slice(0, PREVIEW_MEMBERS).map((m) => ({
      name: maskName(m.name),
      color: m.color,
    })),
    invitedBy: firstName(invite.invitedBy),
    claimName,
    // So the join screen can say up front whether this is view-only.
    role: invite.role,
    expiresAt: invite.expiresAt,
    // Masked like a ghost name: the link may have been forwarded.
    sentTo: invite.email ? maskName(invite.email) : null,
    sentToYou: invite.email && req.user ? req.user.email.toLowerCase() === invite.email : null,
  })
})

/**
 * Joins the invite's trip. A claim invite hands its ghost member to the
 * accepting user, so the ghost's expense history attaches to them; a plain
 * invite adds a new member. A claim invite is spent once its ghost is claimed
 * (or removed): it must not quietly turn into an open editor link.
 */
invitesRouter.post('/:code/accept', requireUser, async (req, res) => {
  const user = currentUser(req)
  const code = validCode(req.params.code)

  const [invite] = await db.select().from(tripInvites).where(eq(tripInvites.code, code))
  if (!invite) throw notFound()
  assertLive(invite)

  const trip = await db.transaction(async (tx) => {
    await lockTrip(tx, invite.tripId)
    const [existing] = await tx
      .select({ id: tripMembers.id })
      .from(tripMembers)
      .where(and(eq(tripMembers.tripId, invite.tripId), eq(tripMembers.userId, user.id)))
    // Accepting is idempotent: re-opening a link you already redeemed just
    // returns the trip, and an existing member who opens someone else's claim
    // link never steals the ghost row.
    if (existing) return loadTripJson(tx, invite.tripId)

    let memberColor: number
    let change
    if (invite.claimMemberId) {
      // Only claims while the row is still a ghost; the trip lock above keeps
      // a concurrent accept from claiming it in between. The ghost's
      // placeholder name (often an email) gives way to the account's name.
      const [ghost] = await tx
        .select()
        .from(tripMembers)
        .where(and(eq(tripMembers.id, invite.claimMemberId), isNull(tripMembers.userId)))
      if (!ghost) throw notFound()
      const [updated] = await tx
        .update(tripMembers)
        .set({ userId: user.id, name: user.displayName, role: invite.role })
        .where(eq(tripMembers.id, ghost.id))
        .returning()
      memberColor = updated!.color
      change = rowChange('member', ghost.id, memberSnap(ghost), memberSnap(updated!))
      // Every link for this spot is spent now, including copies in other inboxes.
      await tx
        .update(tripInvites)
        .set({ revokedAt: new Date() })
        .where(and(eq(tripInvites.claimMemberId, ghost.id), isNull(tripInvites.revokedAt)))
    } else {
      const [{ value: memberCount }] = (await tx
        .select({ value: count() })
        .from(tripMembers)
        .where(eq(tripMembers.tripId, invite.tripId))) as [{ value: number }]
      memberColor = nextColor(memberCount)
      const [inserted] = await tx
        .insert(tripMembers)
        .values({
          tripId: invite.tripId,
          userId: user.id,
          name: user.displayName,
          color: memberColor,
          role: invite.role,
        })
        .returning()
      change = rowChange('member', inserted!.id, null, memberSnap(inserted!))
    }
    // The membership set changed (claim or insert), so other members' polls
    // must pick it up. The early return above for existing members skips this.
    await recordChange(tx, {
      tripId: invite.tripId,
      actor: { userId: user.id, name: user.displayName, color: memberColor },
      type: 'member.joined',
      // Logged for the record only: history never touches account members.
      changes: [change],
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
