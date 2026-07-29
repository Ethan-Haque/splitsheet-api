import { and, asc, eq, inArray, or } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { db, type Db, type Tx } from '../db/index.js'
import { friendships, users } from '../db/schema.js'
import { isUniqueViolation, notFound, validationError } from '../errors.js'
import { friendLookupLimiter } from '../middleware/rate-limit.js'
import { currentUser, uuidOr404 } from '../auth/middleware.js'

const addFriendSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email').max(254),
})

/** Friendships are stored once with user_a < user_b (see schema). */
function orderedPair(a: string, b: string): { userA: string; userB: string } {
  return a < b ? { userA: a, userB: b } : { userA: b, userB: a }
}

/** User ids of everyone `userId` is friends with. */
export async function friendIdsOf(dbx: Db | Tx, userId: string): Promise<Set<string>> {
  const rows = await dbx
    .select({ userA: friendships.userA, userB: friendships.userB })
    .from(friendships)
    .where(or(eq(friendships.userA, userId), eq(friendships.userB, userId)))
  return new Set(rows.map((r) => (r.userA === userId ? r.userB : r.userA)))
}

export const friendsRouter: Router = Router()

friendsRouter.get('/', async (req, res) => {
  const me = currentUser(req).id
  const friendIds = [...(await friendIdsOf(db, me))]
  if (friendIds.length === 0) {
    res.json([])
    return
  }
  const friends = await db
    .select({ id: users.id, email: users.email, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, friendIds))
    .orderBy(asc(users.displayName))
  res.json(friends)
})

/**
 * Tells whether `email` belongs to a registered account, and whose. Shares the
 * registered-email disclosure tradeoff documented on POST / below; kept as a
 * separate read so the frontend can branch (link vs. invite) without
 * interpreting the add-friend validation error.
 */
friendsRouter.post('/lookup', friendLookupLimiter, async (req, res) => {
  const body = addFriendSchema.parse(req.body)
  const [user] = await db
    .select({ id: users.id, email: users.email, displayName: users.displayName })
    .from(users)
    .where(eq(users.email, body.email))
  res.json(user ? { registered: true, user } : { registered: false })
})

/**
 * Befriends the account registered under `email` — mutual and immediate.
 * A "no account" error necessarily reveals whether an email is registered;
 * that's accepted here (unlike anonymous registration) because add-by-email
 * is unusable without it and the endpoint requires a signed-in session.
 */
friendsRouter.post('/', friendLookupLimiter, async (req, res) => {
  const me = currentUser(req)
  const body = addFriendSchema.parse(req.body)

  const [target] = await db
    .select({ id: users.id, email: users.email, displayName: users.displayName })
    .from(users)
    .where(eq(users.email, body.email))
  if (!target) throw validationError({ email: 'No account with that email' })
  if (target.id === me.id) {
    throw validationError({ email: "You can't add yourself" })
  }

  try {
    await db.insert(friendships).values(orderedPair(me.id, target.id))
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw validationError({ email: `You're already friends with ${target.displayName}` })
    }
    throw err
  }
  res.status(201).json(target)
})

friendsRouter.delete('/:userId', async (req, res) => {
  const me = currentUser(req).id
  const friendId = uuidOr404(req.params.userId)
  const pair = orderedPair(me, friendId)

  // Trip memberships are untouched: shared trips keep working after unfriending.
  const removed = await db
    .delete(friendships)
    .where(and(eq(friendships.userA, pair.userA), eq(friendships.userB, pair.userB)))
    .returning({ id: friendships.id })
  if (removed.length === 0) throw notFound()
  res.status(204).end()
})
