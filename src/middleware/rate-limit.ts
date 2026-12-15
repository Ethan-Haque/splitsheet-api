import { ipKeyGenerator, MemoryStore, rateLimit } from 'express-rate-limit'
import { config } from '../config.js'
import { ApiError } from '../errors.js'

/**
 * Off under test, since the suite signs in dozens of users per run.
 * `test/rate-limit.test.ts` turns it back on to test the limits themselves.
 */
let enforced = !config.isTest

/** Every limiter's store, so tests can clear counts between cases. */
const stores: MemoryStore[] = []

export function setRateLimitEnforcement(on: boolean): void {
  enforced = on
}

export async function resetRateLimits(): Promise<void> {
  await Promise.all(stores.map((store) => store.resetAll()))
}

/**
 * Counts live in process memory, which is enough for a single-container
 * deploy; a second replica would need a shared store.
 *
 * `perUser` keys on the account instead of the IP for signed-in routes, so
 * people behind a shared NAT don't share a budget. `ipKeyGenerator` groups
 * IPv6 by /64, which express-rate-limit requires for custom IP keys.
 */
function limiter(windowMs: number, limit: number, message: string, perUser = false) {
  // Held explicitly rather than left to the default so `resetRateLimits` has
  // something to clear.
  const store = new MemoryStore()
  stores.push(store)
  return rateLimit({
    windowMs,
    limit,
    store,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(perUser ? { keyGenerator: (req) => req.user?.id ?? ipKeyGenerator(req.ip ?? '') } : {}),
    skip: () => !enforced,
    // Route the 429 through errorHandler so the body matches every other
    // error the frontend parses; the code lets forms back off instead of
    // treating it as a field problem.
    handler: (_req, _res, next) => next(new ApiError(429, message, undefined, 'rate_limited')),
  })
}

export const loginLimiter = limiter(
  15 * 60_000,
  10,
  'Too many login attempts. Try again in a few minutes.',
)

export const registerLimiter = limiter(
  60 * 60_000,
  5,
  'Too many accounts created from this address. Try again later.',
)

/**
 * Resend-verification and forgot-password each put mail in someone's inbox on
 * an anonymous request; without a cap they're a free way to flood an address.
 * One store shared by both, so alternating routes doesn't double the budget.
 */
export const emailLimiter = limiter(
  15 * 60_000,
  5,
  'Too many emails requested. Try again in a few minutes.',
)

/**
 * Reset tokens are long and random, so this is not about guessing them; it
 * bounds the argon2 hash each attempt pays for before the token is checked.
 */
export const resetPasswordLimiter = limiter(
  15 * 60_000,
  10,
  'Too many password reset attempts. Try again in a few minutes.',
)

/**
 * Owners can send invites to any address they type, so bound how many per
 * account; applied only when the request actually sends mail.
 */
export const inviteEmailLimiter = limiter(
  60 * 60_000,
  30,
  'Too many invite emails sent. Try again later.',
  true,
)

/**
 * Add-by-email necessarily confirms whether an address has an account (see the
 * note on POST /api/friends). That disclosure is fine one lookup at a time and
 * not fine at scraping speed, so the rate is what gets bounded. Keyed per
 * account: both routes require a session.
 */
export const friendLookupLimiter = limiter(
  15 * 60_000,
  30,
  'Too many lookups. Try again in a few minutes.',
  true,
)

/**
 * Receipts are the only route that writes to disk, and each one may be
 * MAX_RECEIPT_BYTES. Membership alone is not a budget, so cap the rate too:
 * without this a single member can fill the volume. Keyed per account.
 */
export const receiptUploadLimiter = limiter(
  15 * 60_000,
  60,
  'Too many uploads. Try again in a few minutes.',
  true,
)

/**
 * Each scan spends one of the month's free Vision units, so one account
 * can't burn through the shared monthly cap in an afternoon.
 */
export const receiptScanLimiter = limiter(
  15 * 60_000,
  20,
  'Too many scans. Try again in a few minutes.',
  true,
)
