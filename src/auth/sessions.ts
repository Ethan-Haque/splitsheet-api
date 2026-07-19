import { createHash, randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { sessions, users } from '../db/schema.js'

export const SESSION_COOKIE = 'session'

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
/** Sliding expiry: refresh the row once it is more than a day old. */
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000

/** Only the SHA-256 of the token is stored; a DB leak exposes no usable tokens. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export type SessionUser = {
  id: string
  email: string
  displayName: string
}

export async function createSession(userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  await db.insert(sessions).values({ tokenHash: hashToken(token), userId, expiresAt })
  return { token, expiresAt }
}

export async function validateSessionToken(token: string): Promise<SessionUser | null> {
  const [row] = await db
    .select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      id: users.id,
      email: users.email,
      displayName: users.displayName,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, hashToken(token)))

  if (!row) return null
  const now = Date.now()
  if (row.expiresAt.getTime() <= now) {
    await db.delete(sessions).where(eq(sessions.id, row.sessionId))
    return null
  }
  const issuedAt = row.expiresAt.getTime() - SESSION_TTL_MS
  if (now - issuedAt > RENEW_AFTER_MS) {
    await db
      .update(sessions)
      .set({ expiresAt: new Date(now + SESSION_TTL_MS) })
      .where(eq(sessions.id, row.sessionId))
  }
  return { id: row.id, email: row.email, displayName: row.displayName }
}

export async function destroySession(token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token)))
}

function cookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: config.cookieSameSite,
    secure: config.isProduction,
    path: '/',
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
  }
}

/** The session token carried by the request, or null if there isn't a usable one. */
export function readSessionCookie(req: Request): string | null {
  const cookies = req.cookies as Record<string, unknown> | undefined
  const token = cookies?.[SESSION_COOKIE]
  return typeof token === 'string' && token !== '' ? token : null
}

export function setSessionCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(), expires: expiresAt })
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, cookieOptions())
}
