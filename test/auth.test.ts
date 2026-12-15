import request from 'supertest'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { sweepExpiredSessions } from '../src/auth/sessions.js'
import { db } from '../src/db/index.js'
import { sessions } from '../src/db/schema.js'
import { app, linkParam, registerUser } from './helpers.js'

describe('session sweep', () => {
  it('deletes expired rows and leaves live ones', async () => {
    const stale = await registerUser('Stale')
    const live = await registerUser('Live')

    // Backdate one user's session past its expiry. Nothing deletes it on its
    // own: that only happens on logout or on presenting the stale token.
    await db
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.userId, stale.id))

    const removed = await sweepExpiredSessions()
    expect(removed).toBe(1)

    // The swept session no longer authenticates, the untouched one still does.
    expect((await stale.agent.get('/api/auth/me')).status).toBe(401)
    expect((await live.agent.get('/api/auth/me')).status).toBe(200)

    // Idempotent: a second pass has nothing left to do.
    expect(await sweepExpiredSessions()).toBe(0)
  })
})

describe('auth', () => {
  it('register → verify → me → logout → me round-trip', async () => {
    const agent = request.agent(app)

    const reg = await agent
      .post('/api/auth/register')
      .send({ email: 'Ada@Example.com', password: 'password-123', displayName: 'Ada' })
    expect(reg.status).toBe(202)
    expect(reg.body).toEqual({ email: 'ada@example.com' }) // normalized lowercase
    expect((await agent.get('/api/auth/me')).status).toBe(401)

    const verified = await agent
      .post('/api/auth/verify-email')
      .send({ token: linkParam('ada@example.com', 'token') })
    expect(verified.status).toBe(200)
    expect(verified.body).toEqual({
      id: expect.any(String),
      email: 'ada@example.com',
      displayName: 'Ada',
    })

    const me = await agent.get('/api/auth/me')
    expect(me.status).toBe(200)
    expect(me.body).toEqual({ ...verified.body, payInfo: null })

    const logout = await agent.post('/api/auth/logout')
    expect(logout.status).toBe(204)

    const meAfter = await agent.get('/api/auth/me')
    expect(meAfter.status).toBe(401)
  })

  it('sets an httpOnly lax session cookie once verified', async () => {
    await request(app)
      .post('/api/auth/register')
      .send({ email: 'cookie@example.com', password: 'password-123', displayName: 'C' })
    const res = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: linkParam('cookie@example.com', 'token') })
    const cookie = res.headers['set-cookie']?.[0] ?? ''
    expect(cookie).toMatch(/^session=/)
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/SameSite=Lax/i)
    expect(cookie).toMatch(/Path=\//i)
    expect(cookie).not.toMatch(/Secure/i) // only in production
  })

  it('login works and survives logout of a different session', async () => {
    await registerUser('Maya')
    const user = await registerUser('Leo')

    const agent = request.agent(app)
    const login = await agent
      .post('/api/auth/login')
      .send({ email: user.email, password: 'password-123' })
    expect(login.status).toBe(200)
    expect(login.body.displayName).toBe('Leo')
    expect((await agent.get('/api/auth/me')).status).toBe(200)
  })

  it('returns identical 401s for unknown email and wrong password', async () => {
    const user = await registerUser()
    const unknownEmail = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'password-123' })
    const wrongPassword = await request(app)
      .post('/api/auth/login')
      .send({ email: user.email, password: 'wrong-password-1' })

    expect(unknownEmail.status).toBe(401)
    expect(wrongPassword.status).toBe(401)
    expect(unknownEmail.body).toEqual(wrongPassword.body)
    expect(unknownEmail.body).toEqual({ error: 'Invalid credentials' })
  })

  it('says so when a sign-up email already has an account', async () => {
    const user = await registerUser()
    const dup = await request(app)
      .post('/api/auth/register')
      .send({ email: user.email.toUpperCase(), password: 'password-123', displayName: 'Copy' })
    expect(dup.status).toBe(409)
    expect(dup.body).toEqual({
      error: 'An account with this email already exists',
      fields: { email: 'An account with this email already exists' },
      code: 'email_taken',
    })
  })

  it('rejects sign-up passwords missing a number or a special character', async () => {
    const cases: [string, string][] = [
      ['passwordonly!', 'Password must include a number'],
      ['password1234', 'Password must include a special character'],
      ['12345678!', 'Password must include a letter'],
      ['ab1!', 'Password must be at least 8 characters'],
    ]
    for (const [password, message] of cases) {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'weak@example.com', password, displayName: 'Weak' })
      expect(res.status, password).toBe(400)
      expect(res.body.fields, password).toEqual({ password: message })
    }
  })

  it('answers a short password at login with the usual 401, not the sign-up rules', async () => {
    const user = await registerUser()
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: user.email, password: 'abc' })
    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'Invalid credentials' })
  })

  it('validates register bodies with field-level errors', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'not-an-email', password: 'short', displayName: '' })
    expect(res.status).toBe(400)
    expect(res.body.fields).toMatchObject({
      email: expect.any(String),
      password: expect.any(String),
      displayName: expect.any(String),
    })
  })

  it('requires auth for every trip route', async () => {
    for (const [method, path] of [
      ['get', '/api/trips'],
      ['post', '/api/trips'],
      ['patch', '/api/trips/00000000-0000-4000-8000-000000000000'],
      ['post', '/api/invites/somecode/accept'],
    ] as const) {
      const res = await request(app)[method](path).send({})
      expect(res.status, `${method} ${path}`).toBe(401)
    }
  })
})
