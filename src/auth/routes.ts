import { eq } from 'drizzle-orm'
import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db/index.js'
import { users } from '../db/schema.js'
import { ApiError, isUniqueViolation } from '../errors.js'
import { loginLimiter, registerLimiter } from '../middleware/rate-limit.js'
import { requireUser, currentUser } from './middleware.js'
import { hashPassword, verifyDummyPassword, verifyPassword } from './passwords.js'
import {
  clearSessionCookie,
  createSession,
  destroySession,
  readSessionCookie,
  setSessionCookie,
} from './sessions.js'

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email').max(254),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
})

const registerSchema = credentialsSchema.extend({
  displayName: z.string().trim().min(1, 'Display name is required').max(100),
})

export const authRouter: Router = Router()

authRouter.post('/register', registerLimiter, async (req, res) => {
  const body = registerSchema.parse(req.body)
  const passwordHash = await hashPassword(body.password)

  let user: { id: string; email: string; displayName: string }
  try {
    const [inserted] = await db
      .insert(users)
      .values({ email: body.email, passwordHash, displayName: body.displayName })
      .returning({ id: users.id, email: users.email, displayName: users.displayName })
    user = inserted!
  } catch (err) {
    // Uniform message: never reveal whether an email is already registered.
    if (isUniqueViolation(err)) throw new ApiError(400, 'Registration failed')
    throw err
  }

  const { token, expiresAt } = await createSession(user.id)
  setSessionCookie(res, token, expiresAt)
  res.status(201).json(user)
})

authRouter.post('/login', loginLimiter, async (req, res) => {
  const body = credentialsSchema.parse(req.body)
  const [user] = await db.select().from(users).where(eq(users.email, body.email))

  // Same status, body, and roughly the same latency whether the email is
  // unknown or the password is wrong: the miss path still pays for one argon2
  // verification, so timing does not reveal which emails have accounts.
  const ok = user
    ? await verifyPassword(user.passwordHash, body.password)
    : await verifyDummyPassword(body.password)
  if (!ok || !user) throw new ApiError(401, 'Invalid credentials')

  const { token, expiresAt } = await createSession(user.id)
  setSessionCookie(res, token, expiresAt)
  res.json({ id: user.id, email: user.email, displayName: user.displayName })
})

authRouter.post('/logout', async (req, res) => {
  const token = readSessionCookie(req)
  if (token) await destroySession(token)
  clearSessionCookie(res)
  res.status(204).end()
})

authRouter.get('/me', requireUser, (req, res) => {
  res.json(currentUser(req))
})
