import { randomBytes } from 'node:crypto'
import { and, eq, gt, lt } from 'drizzle-orm'
import { db } from '../db/index.js'
import { emailTokens } from '../db/schema.js'
import { hashToken } from './sessions.js'

export type EmailTokenPurpose = 'verify' | 'reset'

const TTL_MS: Record<EmailTokenPurpose, number> = {
  verify: 24 * 60 * 60 * 1000,
  // Short: a reset link is a password-equivalent sitting in an inbox.
  reset: 60 * 60 * 1000,
}

/** Mints a token, replacing any earlier one of the same purpose so only the newest link works. */
export async function issueEmailToken(userId: string, purpose: EmailTokenPurpose): Promise<string> {
  const token = randomBytes(32).toString('base64url')
  await db.transaction(async (tx) => {
    await tx
      .delete(emailTokens)
      .where(and(eq(emailTokens.userId, userId), eq(emailTokens.purpose, purpose)))
    await tx.insert(emailTokens).values({
      userId,
      purpose,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + TTL_MS[purpose]),
    })
  })
  return token
}

/**
 * Deletes and returns the token's user in one statement, so two concurrent
 * redemptions can't both succeed. Expired tokens are left for the sweep.
 */
export async function consumeEmailToken(
  token: string,
  purpose: EmailTokenPurpose,
): Promise<string | null> {
  const [row] = await db
    .delete(emailTokens)
    .where(
      and(
        eq(emailTokens.tokenHash, hashToken(token)),
        eq(emailTokens.purpose, purpose),
        gt(emailTokens.expiresAt, new Date()),
      ),
    )
    .returning({ userId: emailTokens.userId })
  return row?.userId ?? null
}

export async function sweepExpiredEmailTokens(): Promise<number> {
  const deleted = await db
    .delete(emailTokens)
    .where(lt(emailTokens.expiresAt, new Date()))
    .returning({ id: emailTokens.id })
  return deleted.length
}
