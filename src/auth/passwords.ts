import { randomBytes } from 'node:crypto'
import argon2 from 'argon2'

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password)
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password)
  } catch {
    return false
  }
}

/** A hash of a password nobody holds, built once per process. */
const DUMMY_HASH = await hashPassword(randomBytes(32).toString('hex'))

/**
 * Always false, but spends the same argon2 work a real check would. Login
 * calls this when the email is unknown so a miss cannot be distinguished from
 * a wrong password by response timing.
 */
export async function verifyDummyPassword(password: string): Promise<boolean> {
  await verifyPassword(DUMMY_HASH, password)
  return false
}
