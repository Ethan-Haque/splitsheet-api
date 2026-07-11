import { rateLimit } from 'express-rate-limit'
import { config } from '../config.js'
import { ApiError } from '../errors.js'

/**
 * Per-IP limiter for credential endpoints. Counts live in process memory,
 * which is enough for a single-container deploy; a second replica would need
 * a shared store.
 */
function limiter(windowMs: number, limit: number, message: string) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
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
