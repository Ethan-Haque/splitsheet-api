import { eq } from 'drizzle-orm'
import { Router, type Response } from 'express'
import { z } from 'zod'
import { inBackground } from '../background.js'
import { db } from '../db/index.js'
import { sessions, users } from '../db/schema.js'
import { ApiError, isUniqueViolation } from '../errors.js'
import { appLink, sendMail } from '../mail/index.js'
import { passwordResetMail, verifyEmailMail } from '../mail/templates.js'
import {
  emailLimiter,
  loginLimiter,
  registerLimiter,
  resetPasswordLimiter,
} from '../middleware/rate-limit.js'
import { consumeEmailToken, issueEmailToken } from './email-tokens.js'
import { requireUser, currentUser } from './middleware.js'
import { hashPassword, verifyDummyPassword, verifyPassword } from './passwords.js'
import {
  clearSessionCookie,
  createSession,
  destroySession,
  readSessionCookie,
  setSessionCookie,
} from './sessions.js'

const emailSchema = z.string().trim().toLowerCase().email('Enter a valid email').max(254)
/**
 * Rules for a password being set (sign-up, reset). Mirrored by the frontend's
 * `lib/auth-validation.ts` so the checklist there matches what this accepts.
 */
const newPasswordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(200, 'Password must be at most 200 characters')
  .regex(/[A-Za-z]/, 'Password must include a letter')
  .regex(/[0-9]/, 'Password must include a number')
  .regex(/[^A-Za-z0-9]/, 'Password must include a special character')

/**
 * Login checks nothing about the password's shape: accounts made under older,
 * looser rules must still sign in, and a too-short password should get the
 * same 401 as a wrong one rather than a hint about the policy.
 */
const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Enter your password').max(200),
})

const registerSchema = z.object({
  email: emailSchema,
  password: newPasswordSchema,
  displayName: z.string().trim().min(1, 'Display name is required').max(100),
  // Where the verify link lands afterwards (an invite page, typically). Only
  // same-site paths: `//host` and `/\host` are both read as another origin.
  next: z
    .string()
    .max(500)
    .regex(/^\/(?![/\\])/, 'Must be a path on this site')
    .optional(),
})

const emailOnlySchema = z.object({ email: emailSchema })
const tokenSchema = z.object({ token: z.string().min(1).max(200) })
const resetSchema = tokenSchema.extend({ password: newPasswordSchema })

function invalidLink(): ApiError {
  return new ApiError(400, 'This link is invalid or has expired', undefined, 'token_invalid')
}

type UserJson = { id: string; email: string; displayName: string }

async function signIn(res: Response, userId: string): Promise<void> {
  const { token, expiresAt } = await createSession(userId)
  setSessionCookie(res, token, expiresAt)
}

async function sendVerification(user: UserJson, next?: string): Promise<void> {
  const token = await issueEmailToken(user.id, 'verify')
  sendMail(
    { email: user.email, name: user.displayName },
    verifyEmailMail(user.displayName, appLink('/verify-email', { token, next })),
    'verify',
  )
}

export const authRouter: Router = Router()

authRouter.post('/register', registerLimiter, async (req, res) => {
  const body = registerSchema.parse(req.body)
  const passwordHash = await hashPassword(body.password)

  let user: UserJson
  try {
    const [inserted] = await db
      .insert(users)
      .values({ email: body.email, passwordHash, displayName: body.displayName })
      .returning({ id: users.id, email: users.email, displayName: users.displayName })
    user = inserted!
  } catch (err) {
    // Deliberately says so: a dead-end "registration failed" left people stuck,
    // and sign-up is rate limited, so this is no faster to scrape than POST
    // /api/friends/lookup. Login and forgot-password still answer uniformly.
    if (isUniqueViolation(err)) {
      const message = 'An account with this email already exists'
      throw new ApiError(409, message, { email: message }, 'email_taken')
    }
    throw err
  }

  // No session until the address is confirmed: an account that can't receive
  // mail can't recover its password or be reached by invites either.
  await sendVerification(user, body.next)
  res.status(202).json({ email: user.email })
})

authRouter.post('/login', loginLimiter, async (req, res) => {
  const body = loginSchema.parse(req.body)
  const [user] = await db.select().from(users).where(eq(users.email, body.email))

  // Same status, body, and roughly the same latency whether the email is
  // unknown or the password is wrong: the miss path still pays for one argon2
  // verification, so timing does not reveal which emails have accounts.
  const ok = user
    ? await verifyPassword(user.passwordHash, body.password)
    : await verifyDummyPassword(body.password)
  if (!ok || !user) throw new ApiError(401, 'Invalid credentials')
  // Only past the password check, so this can't be used to probe which
  // addresses have unfinished sign-ups.
  if (!user.emailVerifiedAt) {
    throw new ApiError(403, 'Confirm your email address first', undefined, 'email_unverified')
  }

  await signIn(res, user.id)
  res.json({ id: user.id, email: user.email, displayName: user.displayName })
})

authRouter.post('/verify-email', async (req, res) => {
  const { token } = tokenSchema.parse(req.body)
  const userId = await consumeEmailToken(token, 'verify')
  if (!userId) throw invalidLink()
  const [user] = await db
    .update(users)
    .set({ emailVerifiedAt: new Date() })
    .where(eq(users.id, userId))
    .returning({ id: users.id, email: users.email, displayName: users.displayName })
  // Following the emailed link is what proves the address, so it signs in too.
  await signIn(res, userId)
  res.json(user)
})

authRouter.post('/resend-verification', emailLimiter, (req, res) => {
  const { email } = emailOnlySchema.parse(req.body)
  inBackground('Failed to resend verification', async () => {
    const [user] = await db.select().from(users).where(eq(users.email, email))
    if (user && !user.emailVerifiedAt) await sendVerification(user)
  })
  res.status(204).end()
})

authRouter.post('/forgot-password', emailLimiter, (req, res) => {
  const { email } = emailOnlySchema.parse(req.body)
  inBackground('Failed to send password reset', async () => {
    const [user] = await db.select().from(users).where(eq(users.email, email))
    if (!user) return
    const token = await issueEmailToken(user.id, 'reset')
    sendMail(
      { email: user.email, name: user.displayName },
      passwordResetMail(user.displayName, appLink('/reset-password', { token })),
      'reset',
    )
  })
  res.status(204).end()
})

authRouter.post('/reset-password', resetPasswordLimiter, async (req, res) => {
  const body = resetSchema.parse(req.body)
  const userId = await consumeEmailToken(body.token, 'reset')
  if (!userId) throw invalidLink()
  const passwordHash = await hashPassword(body.password)
  const user = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(users)
      // Receiving the reset link proves the address as well as verifying would.
      .set({ passwordHash, emailVerifiedAt: new Date() })
      .where(eq(users.id, userId))
      .returning({ id: users.id, email: users.email, displayName: users.displayName })
    // A reset is often a response to someone else being signed in.
    await tx.delete(sessions).where(eq(sessions.userId, userId))
    return updated!
  })
  await signIn(res, userId)
  res.json(user)
})

authRouter.post('/logout', async (req, res) => {
  const token = readSessionCookie(req)
  if (token) await destroySession(token)
  clearSessionCookie(res)
  res.status(204).end()
})

async function meJson(user: { id: string; email: string; displayName: string }) {
  const [row] = await db.select({ payInfo: users.payInfo }).from(users).where(eq(users.id, user.id))
  return { ...user, payInfo: row?.payInfo ?? null }
}

authRouter.get('/me', requireUser, async (req, res) => {
  res.json(await meJson(currentUser(req)))
})

const mePatchSchema = z.object({
  // How trip-mates should pay you; blank clears it.
  payInfo: z
    .string()
    .trim()
    .max(200, 'Keep it under 200 characters')
    .nullable()
    .transform((v) => (v ? v : null)),
})

authRouter.patch('/me', requireUser, async (req, res) => {
  const body = mePatchSchema.parse(req.body)
  const user = currentUser(req)
  await db.update(users).set({ payInfo: body.payInfo }).where(eq(users.id, user.id))
  res.json(await meJson(user))
})
