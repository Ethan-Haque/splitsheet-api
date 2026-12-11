import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'
import { resetRateLimits, setRateLimitEnforcement } from '../src/middleware/rate-limit.js'
import { app, registerUser } from './helpers.js'

/**
 * Limiting is disabled for the rest of the suite (see `rate-limit.ts`), so
 * these tests switch it on and back off afterwards.
 * Counts are cleared on both sides: a partially spent window must not leak
 * into another file, and these cases must not inherit one either.
 */
describe('rate limiting', () => {
  afterEach(async () => {
    setRateLimitEnforcement(false)
    await resetRateLimits()
  })

  it('429s past the login limit, in the same error shape as every other error', async () => {
    // Registered before enforcement goes on: the register limiter is stricter
    // than the login one and would otherwise reject this setup.
    const user = await registerUser()
    setRateLimitEnforcement(true)
    await resetRateLimits()

    const attempt = () =>
      request(app).post('/api/auth/login').send({ email: user.email, password: 'wrong-password' })

    // The limit is 10 per 15 minutes; a wrong password still spends the budget.
    for (let i = 0; i < 10; i++) {
      expect((await attempt()).status).toBe(401)
    }

    const limited = await attempt()
    expect(limited.status).toBe(429)
    expect(limited.body).toEqual({
      error: 'Too many login attempts. Try again in a few minutes.',
      code: 'rate_limited',
    })

    // Even the correct password is refused once the window is spent, so the
    // limiter is bounding attempts rather than failures.
    const correct = await request(app)
      .post('/api/auth/login')
      .send({ email: user.email, password: 'password-123' })
    expect(correct.status).toBe(429)
  })

  it('keys the friend-lookup limit per account, not per address', async () => {
    const alice = await registerUser('Alice')
    const bob = await registerUser('Bob')
    setRateLimitEnforcement(true)
    await resetRateLimits()

    // Alice spends her own 30-per-15-minutes budget.
    for (let i = 0; i < 30; i++) {
      const res = await alice.agent
        .post('/api/friends/lookup')
        .send({ email: 'nobody@example.com' })
      expect(res.status).not.toBe(429)
    }
    const spent = await alice.agent
      .post('/api/friends/lookup')
      .send({ email: 'nobody@example.com' })
    expect(spent.status).toBe(429)
    expect(spent.body).toEqual({
      error: 'Too many lookups. Try again in a few minutes.',
      code: 'rate_limited',
    })

    // Bob shares Alice's IP in the test process but not her budget.
    const bobsTurn = await bob.agent
      .post('/api/friends/lookup')
      .send({ email: 'nobody@example.com' })
    expect(bobsTurn.status).not.toBe(429)
  })

  it('does not limit while enforcement is off', async () => {
    const user = await registerUser()
    for (let i = 0; i < 12; i++) {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: user.email, password: 'wrong-password' })
      expect(res.status).toBe(401)
    }
  })

  it('limits reset-password attempts, even with tokens that do not exist', async () => {
    setRateLimitEnforcement(true)
    await resetRateLimits()
    const attempt = () =>
      request(app)
        .post('/api/auth/reset-password')
        .send({ token: 'not-a-real-token', password: 'new-password-456' })
    for (let i = 0; i < 10; i++) {
      expect((await attempt()).status).toBe(400)
    }
    const limited = await attempt()
    expect(limited.status).toBe(429)
    expect(limited.body.code).toBe('rate_limited')
  })
})
