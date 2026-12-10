import { createHash, randomBytes } from 'node:crypto'
import { eq, lt } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { sessions, users } from '../db/schema.js'
import { logger } from '../middleware/logging.js'

export const SESSION_COOKIE = 'session'

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
/** Sliding expiry: refresh the row once it is more than a day old. */
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000

/** Only the SHA-256 of the token is stored; a DB leak exposes no usable tokens. */
export function hashToken(token: string): string {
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

/** Hourly is plenty: rows are already inert once expired, this reclaims space. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000

/**
 * Deletes every session past its expiry. Logging out and presenting a stale
 * token both delete rows on their own, but neither covers the common case —
 * a tab that is simply closed and never returns — so without this the table
 * only ever grows. Returns the number of rows removed.
 */
export async function sweepExpiredSessions(): Promise<number> {
  const deleted = await db
    .delete(sessions)
    .where(lt(sessions.expiresAt, new Date()))
    .returning({ id: sessions.id })
  return deleted.length
}

/**
 * Starts the background sweep. Called from the server entrypoint rather than at
 * import time so tests can drive `sweepExpiredSessions` directly without a
 * timer running behind them. Unref'd: a pending sweep must not hold the process
 * open during shutdown.
 */
export function startSessionSweep(
  // Other expiring auth rows ride the same timer; passed in rather than
  // imported because they depend on this module for token hashing.
  extraSweeps: Record<string, () => Promise<number>> = {},
): NodeJS.Timeout {
  const sweeps: Record<string, () => Promise<number>> = {
    sessions: sweepExpiredSessions,
    ...extraSweeps,
  }
  const timer = setInterval(() => {
    void Promise.all(
      Object.entries(sweeps).map(async ([table, sweep]) => {
        const removed = await sweep()
        if (removed > 0) logger.info({ table, removed }, 'Swept expired rows')
      }),
    )
      // A failed sweep is not fatal — the next one retries — but an unhandled
      // rejection from a timer would take the process down.
      .catch((err: unknown) => logger.error({ err }, 'Failed to sweep expired rows'))
  }, SWEEP_INTERVAL_MS)
  timer.unref()
  return timer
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
