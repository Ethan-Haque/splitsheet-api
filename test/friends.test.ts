import { describe, expect, it } from 'vitest'
import request from 'supertest'
import { app, makeFriends, registerUser } from './helpers.js'

describe('friends', () => {
  it('adds a friend by email, visible to both sides', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')

    const res = await maya.agent.post('/api/friends').send({ email: leo.email })
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ id: leo.id, email: leo.email, displayName: 'Leo' })

    const mayaList = await maya.agent.get('/api/friends')
    expect(mayaList.body).toEqual([
      { id: leo.id, email: leo.email, displayName: 'Leo' },
    ])
    const leoList = await leo.agent.get('/api/friends')
    expect(leoList.body).toEqual([
      { id: maya.id, email: maya.email, displayName: 'Maya' },
    ])
  })

  it('matches emails case-insensitively', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')
    const res = await maya.agent
      .post('/api/friends')
      .send({ email: leo.email.toUpperCase() })
    expect(res.status).toBe(201)
    expect(res.body.id).toBe(leo.id)
  })

  it('rejects unknown emails, self-adds, and duplicates in either direction', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')

    const unknown = await maya.agent
      .post('/api/friends')
      .send({ email: 'nobody@example.com' })
    expect(unknown.status).toBe(400)
    expect(unknown.body.fields.email).toBeDefined()

    const self = await maya.agent.post('/api/friends').send({ email: maya.email })
    expect(self.status).toBe(400)
    expect(self.body.fields.email).toBeDefined()

    await makeFriends(maya, leo)
    const again = await maya.agent.post('/api/friends').send({ email: leo.email })
    expect(again.status).toBe(400)
    const reversed = await leo.agent.post('/api/friends').send({ email: maya.email })
    expect(reversed.status).toBe(400)
  })

  it('looks up whether an email is registered', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')

    const hit = await maya.agent
      .post('/api/friends/lookup')
      .send({ email: leo.email.toUpperCase() })
    expect(hit.status).toBe(200)
    expect(hit.body).toEqual({
      registered: true,
      user: { id: leo.id, email: leo.email, displayName: 'Leo' },
    })

    const miss = await maya.agent
      .post('/api/friends/lookup')
      .send({ email: 'nobody@example.com' })
    expect(miss.status).toBe(200)
    expect(miss.body).toEqual({ registered: false })

    const invalid = await maya.agent
      .post('/api/friends/lookup')
      .send({ email: 'not-an-email' })
    expect(invalid.status).toBe(400)
    expect(invalid.body.fields.email).toBeDefined()
  })

  it('removes a friendship for both sides', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')
    await makeFriends(maya, leo)

    const res = await leo.agent.delete(`/api/friends/${maya.id}`)
    expect(res.status).toBe(204)
    expect((await maya.agent.get('/api/friends')).body).toEqual([])
    expect((await leo.agent.get('/api/friends')).body).toEqual([])
  })

  it('404s when removing someone who is not a friend', async () => {
    const maya = await registerUser('Maya')
    const stranger = await registerUser('Stranger')
    const res = await maya.agent.delete(`/api/friends/${stranger.id}`)
    expect(res.status).toBe(404)
  })

  it('requires authentication', async () => {
    expect((await request(app).get('/api/friends')).status).toBe(401)
    expect(
      (await request(app).post('/api/friends').send({ email: 'a@b.com' })).status,
    ).toBe(401)
    expect(
      (await request(app).post('/api/friends/lookup').send({ email: 'a@b.com' }))
        .status,
    ).toBe(401)
  })

  it('sorts the friends list by display name', async () => {
    const me = await registerUser('Me')
    const zoe = await registerUser('Zoe')
    const ana = await registerUser('Ana')
    await makeFriends(me, zoe)
    await makeFriends(me, ana)
    const res = await me.agent.get('/api/friends')
    expect(res.body.map((f: { displayName: string }) => f.displayName)).toEqual([
      'Ana',
      'Zoe',
    ])
  })
})
