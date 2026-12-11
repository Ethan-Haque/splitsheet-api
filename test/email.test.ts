import { eq } from 'drizzle-orm'
import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'
import { sweepExpiredEmailTokens } from '../src/auth/email-tokens.js'
import { settleBackgroundWork } from '../src/background.js'
import { db } from '../src/db/index.js'
import { emailTokens, users } from '../src/db/schema.js'
import { sentMail } from '../src/mail/index.js'
import { escapeHtml, tripInviteMail } from '../src/mail/templates.js'
import { resetRateLimits, setRateLimitEnforcement } from '../src/middleware/rate-limit.js'
import {
  app,
  createTrip,
  createTripWithGhosts,
  lastMailTo,
  linkParam,
  makeFriends,
  registerUser,
} from './helpers.js'

const PASSWORD = 'password-123'

async function registerUnverified(email: string, extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email, password: PASSWORD, displayName: 'Nova', ...extra })
  expect(res.status).toBe(202)
}

function login(email: string, password = PASSWORD) {
  return request(app).post('/api/auth/login').send({ email, password })
}

describe('email verification', () => {
  it('register sends a verify link and sets no session', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'nova@example.com', password: PASSWORD, displayName: 'Nova' })
    expect(res.status).toBe(202)
    expect(res.headers['set-cookie']).toBeUndefined()

    const mail = lastMailTo('nova@example.com')
    expect(mail.tag).toBe('verify')
    expect(mail.plain).toContain('http://localhost:3000/verify-email?token=')
  })

  it('refuses login until verified, but only after the password checks out', async () => {
    await registerUnverified('nova@example.com')

    const unverified = await login('nova@example.com')
    expect(unverified.status).toBe(403)
    expect(unverified.body).toEqual({
      error: 'Confirm your email address first',
      code: 'email_unverified',
    })

    // A wrong password stays the uniform 401, so this can't probe sign-ups.
    const wrong = await login('nova@example.com', 'wrong-password')
    expect(wrong.status).toBe(401)
    expect(wrong.body).toEqual({ error: 'Invalid credentials' })

    const token = linkParam('nova@example.com', 'token')
    expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(200)
    expect((await login('nova@example.com')).status).toBe(200)
  })

  it('verify tokens are single-use', async () => {
    await registerUnverified('nova@example.com')
    const token = linkParam('nova@example.com', 'token')
    expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(200)
    const again = await request(app).post('/api/auth/verify-email').send({ token })
    expect(again.status).toBe(400)
    expect(again.body).toEqual({
      error: 'This link is invalid or has expired',
      code: 'token_invalid',
    })
  })

  it('expired tokens are refused and swept', async () => {
    await registerUnverified('nova@example.com')
    const token = linkParam('nova@example.com', 'token')
    await db.update(emailTokens).set({ expiresAt: new Date(Date.now() - 1000) })

    const res = await request(app).post('/api/auth/verify-email').send({ token })
    expect(res.status).toBe(400)
    expect(await sweepExpiredEmailTokens()).toBe(1)
  })

  it('resend replaces the earlier link', async () => {
    await registerUnverified('nova@example.com')
    const first = linkParam('nova@example.com', 'token')

    const resend = await request(app)
      .post('/api/auth/resend-verification')
      .send({ email: 'NOVA@example.com' })
    expect(resend.status).toBe(204)
    await settleBackgroundWork()
    const second = linkParam('nova@example.com', 'token')
    expect(second).not.toBe(first)

    expect((await request(app).post('/api/auth/verify-email').send({ token: first })).status).toBe(
      400,
    )
    expect((await request(app).post('/api/auth/verify-email').send({ token: second })).status).toBe(
      200,
    )
  })

  it('resend answers the same for unknown and already-verified emails, sending nothing', async () => {
    const verified = await registerUser()
    const before = sentMail.length
    for (const email of ['nobody@example.com', verified.email]) {
      const res = await request(app).post('/api/auth/resend-verification').send({ email })
      expect(res.status).toBe(204)
    }
    await settleBackgroundWork()
    expect(sentMail.length).toBe(before)
  })

  it('carries a same-site next path into the verify link, and rejects other origins', async () => {
    await registerUnverified('nova@example.com', { next: '/join/abc123' })
    expect(linkParam('nova@example.com', 'next')).toBe('/join/abc123')

    for (const next of ['//evil.example', '/\\evil.example', 'https://evil.example']) {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'other@example.com', password: PASSWORD, displayName: 'O', next })
      expect(res.status, next).toBe(400)
      expect(res.body.fields).toHaveProperty('next')
    }
  })
})

describe('password reset', () => {
  it('resets the password, verifies the email, and signs out every other session', async () => {
    const user = await registerUser('Maya')
    const otherDevice = request.agent(app)
    expect(
      (await otherDevice.post('/api/auth/login').send({ email: user.email, password: PASSWORD }))
        .status,
    ).toBe(200)

    const forgot = await request(app).post('/api/auth/forgot-password').send({ email: user.email })
    expect(forgot.status).toBe(204)
    await settleBackgroundWork()
    expect(lastMailTo(user.email).tag).toBe('reset')
    const token = linkParam(user.email, 'token')

    const fresh = request.agent(app)
    const reset = await fresh
      .post('/api/auth/reset-password')
      .send({ token, password: 'new-password-456' })
    expect(reset.status).toBe(200)
    expect(reset.body).toMatchObject({ id: user.id, email: user.email })

    expect((await fresh.get('/api/auth/me')).status).toBe(200)
    expect((await user.agent.get('/api/auth/me')).status).toBe(401)
    expect((await otherDevice.get('/api/auth/me')).status).toBe(401)
    expect((await login(user.email)).status).toBe(401)
    expect((await login(user.email, 'new-password-456')).status).toBe(200)

    // Single-use.
    const again = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: 'third-password-789' })
    expect(again.status).toBe(400)
  })

  it('a reset also verifies an unverified account', async () => {
    await registerUnverified('nova@example.com')
    await request(app).post('/api/auth/forgot-password').send({ email: 'nova@example.com' })
    await settleBackgroundWork()
    const token = linkParam('nova@example.com', 'token')
    expect(
      (
        await request(app)
          .post('/api/auth/reset-password')
          .send({ token, password: 'new-password-456' })
      ).status,
    ).toBe(200)
    const [row] = await db.select().from(users).where(eq(users.email, 'nova@example.com'))
    expect(row!.emailVerifiedAt).not.toBeNull()
  })

  it('checks the new password before spending the reset token', async () => {
    const user = await registerUser()
    await request(app).post('/api/auth/forgot-password').send({ email: user.email })
    await settleBackgroundWork()
    const token = linkParam(user.email, 'token')

    const weak = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: 'nospecial123' })
    expect(weak.status).toBe(400)
    expect(weak.body.fields).toEqual({ password: 'Password must include a special character' })

    const ok = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: 'new-password-456' })
    expect(ok.status).toBe(200)
  })

  it('a verify token cannot be used as a reset token', async () => {
    await registerUnverified('nova@example.com')
    const token = linkParam('nova@example.com', 'token')
    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: 'new-password-456' })
    expect(res.status).toBe(400)
  })

  it('forgot-password answers the same for unknown emails and sends nothing', async () => {
    const res = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'nobody@example.com' })
    expect(res.status).toBe(204)
    await settleBackgroundWork()
    expect(sentMail).toHaveLength(0)
  })
})

describe('invite emails', () => {
  it('emails the join link with the trip name escaped, and resends to the same address', async () => {
    const owner = await registerUser('Maya')
    const trip = await createTrip(owner, { name: "Bob's <b>Trip</b>" })

    const res = await owner.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ email: 'Friend@Example.com', role: 'editor' })
    expect(res.status).toBe(201)
    expect(res.body.email).toBe('friend@example.com')

    const mail = lastMailTo('friend@example.com')
    expect(mail.tag).toBe('invite')
    expect(mail.subject).toBe('Maya invited you to "Bob\'s <b>Trip</b>" on Splitsheet')
    expect(mail.html).toContain('Bob&#39;s &lt;b&gt;Trip&lt;/b&gt;')
    expect(mail.html).not.toContain('<b>Trip</b>')
    expect(mail.plain).toContain(`http://localhost:3000/join/${res.body.code}`)

    const list = await owner.agent.get(`/api/trips/${trip.id}/invites`)
    expect(list.body.items[0].email).toBe('friend@example.com')

    const before = sentMail.length
    const resend = await owner.agent.post(`/api/trips/${trip.id}/invites/${res.body.code}/resend`)
    expect(resend.status).toBe(204)
    expect(sentMail.length).toBe(before + 1)
  })

  it('sends nothing for a plain link, and refuses to resend one', async () => {
    const owner = await registerUser('Maya')
    const { trip, ghostIds } = await createTripWithGhosts(owner, 1)
    const before = sentMail.length
    const res = await owner.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ghostIds[0] })
    expect(res.status).toBe(201)
    expect(res.body.email).toBeNull()
    expect(sentMail.length).toBe(before)

    const resend = await owner.agent.post(`/api/trips/${trip.id}/invites/${res.body.code}/resend`)
    expect(resend.status).toBe(400)
  })

  it('caps invite emails per account when limiting is on', async () => {
    const owner = await registerUser('Maya')
    const trip = await createTrip(owner)
    setRateLimitEnforcement(true)
    await resetRateLimits()
    try {
      for (let i = 0; i < 30; i++) {
        const res = await owner.agent
          .post(`/api/trips/${trip.id}/invites`)
          .send({ email: `friend${i}@example.com` })
        expect(res.status).toBe(201)
      }
      const limited = await owner.agent
        .post(`/api/trips/${trip.id}/invites`)
        .send({ email: 'one-more@example.com' })
      expect(limited.status).toBe(429)
      // Links without an email don't spend the budget.
      expect((await owner.agent.post(`/api/trips/${trip.id}/invites`).send({})).status).toBe(201)
    } finally {
      setRateLimitEnforcement(false)
      await resetRateLimits()
    }
  })
})

describe('added-to-trip emails', () => {
  it('notifies a friend linked into an existing trip', async () => {
    const owner = await registerUser('Maya')
    const friend = await registerUser('Leo')
    await makeFriends(owner, friend)
    const trip = await createTrip(owner, { name: 'Lisbon' })

    const res = await owner.agent.post(`/api/trips/${trip.id}/members`).send({ userId: friend.id })
    expect(res.status).toBe(201)
    const mail = lastMailTo(friend.email)
    expect(mail.tag).toBe('added-to-trip')
    expect(mail.subject).toBe('Maya added you to "Lisbon"')
    expect(mail.plain).toContain(`http://localhost:3000/trips/${trip.id}`)
  })

  it('notifies friends linked at trip creation, but not for placeholders', async () => {
    const owner = await registerUser('Maya')
    const friend = await registerUser('Leo')
    await makeFriends(owner, friend)
    const before = sentMail.length
    const trip = await createTrip(owner, {
      name: 'Porto',
      memberUserIds: [friend.id],
      ghostMembers: [{ name: 'Sam' }],
    })
    expect(sentMail.length).toBe(before + 1)
    expect(lastMailTo(friend.email).plain).toContain(`/trips/${trip.id}`)
  })
})

describe('email rate limiting', () => {
  afterEach(async () => {
    setRateLimitEnforcement(false)
    await resetRateLimits()
    // Nothing may still be writing tokens when the next test truncates.
    await settleBackgroundWork()
  })

  it('shares one budget across resend and forgot-password', async () => {
    setRateLimitEnforcement(true)
    await resetRateLimits()
    for (let i = 0; i < 5; i++) {
      const path = i % 2 ? '/api/auth/resend-verification' : '/api/auth/forgot-password'
      expect((await request(app).post(path).send({ email: 'x@example.com' })).status).toBe(204)
    }
    const limited = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'x@example.com' })
    expect(limited.status).toBe(429)
  })
})

describe('templates', () => {
  it('escapes every markup character', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    )
  })

  it('keeps subjects on one line', () => {
    expect(tripInviteMail('Maya', 'Line\r\nBcc: evil', 'http://x').subject).toBe(
      'Maya invited you to "Line Bcc: evil" on Splitsheet',
    )
  })
})
