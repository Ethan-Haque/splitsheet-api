import { and, eq } from 'drizzle-orm'
import type { NextFunction, Request, Response } from 'express'
import { db } from '../db/index.js'
import { MEMBER_ROLES, type MemberRole } from '../constants.js'
import { tripMembers } from '../db/schema.js'
import { ApiError, notFound } from '../errors.js'
import { readSessionCookie, validateSessionToken, type SessionUser } from './sessions.js'

declare global {
  // Module augmentation is the only way to add request properties to Express.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser
      tripMember?: TripMember
    }
  }
}

export async function requireUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = readSessionCookie(req)
  const user = token ? await validateSessionToken(token) : null
  if (!user) throw new ApiError(401, 'Authentication required')
  req.user = user
  next()
}

/** Attaches the user when there is a valid session; never refuses the request. */
export async function optionalUser(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const token = readSessionCookie(req)
  const user = token ? await validateSessionToken(token) : null
  if (user) req.user = user
  next()
}

/** The authenticated user attached by `requireUser`. */
export function currentUser(req: Request): SessionUser {
  if (!req.user) throw new ApiError(401, 'Authentication required')
  return req.user
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Route ids come from clients; a non-UUID would make Postgres throw, so 404 early. */
export function uuidOr404(id: string | undefined): string {
  if (!id || !UUID_RE.test(id)) throw notFound()
  return id
}

export type TripMember = typeof tripMembers.$inferSelect

/**
 * The user's membership row for a trip, or 404. Non-members get the same 404
 * as a nonexistent trip so trip existence never leaks.
 */
export async function requireTripMember(userId: string, tripId: string): Promise<TripMember> {
  const [member] = await db
    .select()
    .from(tripMembers)
    .where(and(eq(tripMembers.tripId, uuidOr404(tripId)), eq(tripMembers.userId, userId)))
  if (!member) throw notFound()
  return member
}

/** Router middleware for `/:tripId/...` paths: resolves membership or 404s. */
export async function withTripMember(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  req.tripMember = await requireTripMember(currentUser(req).id, req.params.tripId as string)
  next()
}

/** The membership row attached by `withTripMember`. */
export function currentTripMember(req: Request): TripMember {
  if (!req.tripMember) throw notFound()
  return req.tripMember
}

/** True if `role` grants at least the powers of `min`. */
export function hasRole(role: MemberRole, min: MemberRole): boolean {
  return MEMBER_ROLES.indexOf(role) >= MEMBER_ROLES.indexOf(min)
}

/**
 * Route middleware after `withTripMember`: 403 below `min`. Membership is
 * already established here, so the 403 leaks nothing a 404 would hide.
 */
export function requireRole(min: Exclude<MemberRole, 'viewer'>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!hasRole(currentTripMember(req).role, min)) {
      throw new ApiError(
        403,
        min === 'owner' ? 'Only the trip owner can do that' : 'You have view-only access',
      )
    }
    next()
  }
}
