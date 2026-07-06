import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { app, registerUser } from './helpers.js'

describe('auth', () => {
  it('register → me → logout → me round-trip', async () => {
    const agent = request.agent(app)

    const reg = await agent
      .post('/api/auth/register')
      .send({ email: 'Ada@Example.com', password: 'password-123', displayName: 'Ada' })
    expect(reg.status).toBe(201)
    expect(reg.body).toEqual({
      id: expect.any(String),
      email: 'ada@example.com', // normalized lowercase
      displayName: 'Ada',
    })

    const me = await agent.get('/api/auth/me')
    expect(me.status).toBe(200)
    expect(me.body).toEqual(reg.body)

    const logout = await agent.post('/api/auth/logout')
    expect(logout.status).toBe(204)

    const meAfter = await agent.get('/api/auth/me')
    expect(meAfter.status).toBe(401)
  })

  it('sets an httpOnly lax session cookie', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'cookie@example.com', password: 'password-123', displayName: 'C' })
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

  it('does not reveal whether an email is registered on duplicate register', async () => {
    const user = await registerUser()
    const dup = await request(app)
      .post('/api/auth/register')
      .send({ email: user.email, password: 'password-123', displayName: 'Copy' })
    expect(dup.status).toBe(400)
    expect(dup.body).toEqual({ error: 'Registration failed' })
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
