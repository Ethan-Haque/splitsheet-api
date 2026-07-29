import { ipKeyGenerator, rateLimit } from 'express-rate-limit'
import { config } from '../config.js'
import { ApiError } from '../errors.js'

/**
 * Counts live in process memory, which is enough for a single-container
 * deploy; a second replica would need a shared store.
 *
 * `perUser` keys the window on the account rather than the address, for routes
 * that already require a session — one user behind a shared NAT should not
 * spend everyone else's budget. `ipKeyGenerator` normalizes IPv6 into a /64
 * subnet, which express-rate-limit requires of any custom IP-derived key.
 */
function limiter(windowMs: number, limit: number, message: string, perUser = false) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(perUser ? { keyGenerator: (req) => req.user?.id ?? ipKeyGenerator(req.ip ?? '') } : {}),
    // The test suite registers and signs in dozens of users per run.
    skip: () => config.isTest,
    // Route the 429 through errorHandler so the body matches every other
    // error the frontend parses.
    handler: (_req, _res, next) => next(new ApiError(429, message)),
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
