import { eq } from 'drizzle-orm'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { COVER_GRADIENTS } from '../src/constants.js'
import { db } from '../src/db/index.js'
import { tripInvites } from '../src/db/schema.js'
import {
  app,
  createTrip,
  createTripWithGhosts,
  joinAs,
  registerUser,
  validExpense,
} from './helpers.js'

describe('invites', () => {
  it('grants trip access on acceptance as a new member', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice)
    const invite = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ expiresInDays: 7 })
    expect(invite.status).toBe(201)
    expect(invite.body.code).toMatch(/^[A-Za-z0-9_-]{16,}$/)
    expect(new Date(invite.body.expiresAt).getTime()).toBeGreaterThan(Date.now())

    const bob = await registerUser('Bob')
    const accepted = await bob.agent.post(`/api/invites/${invite.body.code}/accept`)
    expect(accepted.status).toBe(200)
    expect(accepted.body.id).toBe(trip.id)
    expect(accepted.body.people.map((p: { name: string }) => p.name)).toContain('Bob')

    const bobTrips = await bob.agent.get('/api/trips')
    expect(bobTrips.body).toHaveLength(1)
    // A plain link grants view-only access by default.
    expect(accepted.body.people.find((p: { name: string }) => p.name === 'Bob').role).toBe('viewer')
    const patch = await bob.agent.patch(`/api/trips/${trip.id}`).send({ name: 'Ours' })
    expect(patch.status).toBe(403)
  })

  it('claims the targeted ghost member, attaching their expense history', async () => {
    const alice = await registerUser('Alice')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(alice, 2)
    const ghostId = ghostIds[0]!

    const expense = await alice.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ghostId, [ownerId, ghostId]))
    expect(expense.status).toBe(201)

    const invite = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ghostId })
    expect(invite.status).toBe(201)

    const bob = await registerUser('Bob')
    const accepted = await bob.agent.post(`/api/invites/${invite.body.code}/accept`)
    expect(accepted.status).toBe(200)
    // No new person row: Bob claimed the ghost.
    expect(accepted.body.people).toHaveLength(trip.people.length)
    // The claimed member id still owns the expense history.
    expect(accepted.body.expenses[0].paidBy).toBe(ghostId)
    // The placeholder name gives way to the claimer's display name.
    const claimed = accepted.body.people.find((p: { id: string }) => p.id === ghostId)
    expect(claimed.name).toBe('Bob')

    // Bob is now a real member through the claimed row.
    const bobTrips = await bob.agent.get('/api/trips')
    expect(bobTrips.body).toHaveLength(1)
  })

  it('adds a fresh member if the targeted ghost was already claimed', async () => {
    const alice = await registerUser('Alice')
    const { trip, ghostIds } = await createTripWithGhosts(alice, 1)
    const invite1 = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ghostIds[0] })
    const invite2 = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ghostIds[0] })

    const bob = await registerUser('Bob')
    await bob.agent.post(`/api/invites/${invite1.body.code}/accept`)
    const carol = await registerUser('Carol')
    const accepted = await carol.agent.post(`/api/invites/${invite2.body.code}/accept`)
    expect(accepted.status).toBe(200)
    // Ghost was taken, so Carol lands as a brand-new member.
    expect(accepted.body.people).toHaveLength(trip.people.length + 1)
    expect(accepted.body.people.map((p: { name: string }) => p.name)).toContain('Carol')
  })

  it('rejects claim invites for non-ghost members', async () => {
    const alice = await registerUser('Alice')
    const { trip, ownerId } = await createTripWithGhosts(alice, 1)
    const res = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ownerId })
    expect(res.status).toBe(400)
    expect(res.body.fields.claimMemberId).toBeDefined()
  })

  it('404s on unknown and expired codes', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice)
    const invite = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ expiresInDays: 1 })
    await db
      .update(tripInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(tripInvites.code, invite.body.code))

    const bob = await registerUser('Bob')
    expect((await bob.agent.post('/api/invites/nope/accept')).status).toBe(404)
    expect((await bob.agent.post(`/api/invites/${invite.body.code}/accept`)).status).toBe(404)
    expect((await bob.agent.get('/api/trips')).body).toEqual([])
  })

  it('returns the trip when accepting one you already belong to', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice)
    const invite = await alice.agent.post(`/api/trips/${trip.id}/invites`).send({})

    const bob = await registerUser('Bob')
    await bob.agent.post(`/api/invites/${invite.body.code}/accept`)
    const again = await bob.agent.post(`/api/invites/${invite.body.code}/accept`)
    expect(again.status).toBe(200)
    expect(again.body.id).toBe(trip.id)
    // The second accept did not add a duplicate member.
    expect(again.body.people).toHaveLength(trip.people.length + 1)

    // The owner opening their own invite also just gets the trip back.
    const self = await alice.agent.post(`/api/invites/${invite.body.code}/accept`)
    expect(self.status).toBe(200)
    expect(self.body.people).toHaveLength(trip.people.length + 1)
  })

  it('leaves the ghost unclaimed when an existing member opens a claim invite', async () => {
    const alice = await registerUser('Alice')
    const { trip, ghostIds } = await createTripWithGhosts(alice, 1)
    const invite = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ghostIds[0] })

    const accepted = await alice.agent.post(`/api/invites/${invite.body.code}/accept`)
    expect(accepted.status).toBe(200)
    const ghost = accepted.body.people.find((p: { id: string }) => p.id === ghostIds[0])
    expect(ghost.name).toBe('Ghost 1')
  })

  it('previews an invite without authentication', async () => {
    const alice = await registerUser('Alice Anderson')
    const trip = await createTrip(alice, {
      name: 'Tokyo 2026',
      location: 'Tokyo, Japan',
      status: 'upcoming',
      cover: COVER_GRADIENTS[2],
    })
    const invite = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ expiresInDays: 7 })

    const res = await request(app).get(`/api/invites/${invite.body.code}`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      tripName: 'Tokyo 2026',
      location: 'Tokyo, Japan',
      startDate: trip.startDate,
      endDate: trip.endDate,
      status: 'upcoming',
      cover: COVER_GRADIENTS[2],
      memberCount: 1,
      // Given name only — the account's surname stays private.
      members: [{ name: 'Alice', color: trip.people[0]!.color }],
      invitedBy: 'Alice',
      claimName: null,
      role: 'viewer',
      expiresAt: invite.body.expiresAt,
    })
  })

  it('caps preview avatars at five while counting every member', async () => {
    const alice = await registerUser('Alice')
    const { trip } = await createTripWithGhosts(alice, 6)
    const invite = await alice.agent.post(`/api/trips/${trip.id}/invites`).send({})

    const res = await request(app).get(`/api/invites/${invite.body.code}`)
    expect(res.status).toBe(200)
    expect(res.body.memberCount).toBe(7)
    expect(res.body.members).toHaveLength(5)
    expect(res.body.members[0].name).toBe('Alice')
  })

  it('masks email-shaped names in the preview', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice, {
      ghostMembers: [{ name: 'dave@example.com' }],
    })
    const ghost = trip.people.find((p) => p.name === 'dave@example.com')!
    const invite = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ghost.id })

    const res = await request(app).get(`/api/invites/${invite.body.code}`)
    expect(res.status).toBe(200)
    expect(res.body.claimName).toBe('d•••@example.com')
    // The same ghost in the avatar row is masked too.
    expect(res.body.members.map((m: { name: string }) => m.name)).toEqual([
      'Alice',
      'd•••@example.com',
    ])
  })

  it('previews a claim invite with the ghost placeholder name', async () => {
    const alice = await registerUser('Alice')
    const { trip, ghostIds } = await createTripWithGhosts(alice, 1)
    const invite = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ghostIds[0] })

    const res = await request(app).get(`/api/invites/${invite.body.code}`)
    expect(res.body.claimName).toBe('Ghost')
  })

  it('never exposes ids, emails, or amounts in a preview', async () => {
    const alice = await registerUser('Alice')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(alice, 1)
    await alice.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, ghostIds[0]!]))
    const invite = await alice.agent.post(`/api/trips/${trip.id}/invites`).send({})

    const res = await request(app).get(`/api/invites/${invite.body.code}`)
    const body = JSON.stringify(res.body)
    for (const secret of [trip.id, ownerId, ghostIds[0]!, alice.email, alice.id, '90']) {
      expect(body).not.toContain(secret)
    }
  })

  it('404s previews of unknown and expired codes identically', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice)
    const invite = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ expiresInDays: 1 })
    await db
      .update(tripInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(tripInvites.code, invite.body.code))

    const unknown = await request(app).get('/api/invites/nope')
    const expired = await request(app).get(`/api/invites/${invite.body.code}`)
    const overlong = await request(app).get(`/api/invites/${'x'.repeat(101)}`)
    for (const res of [unknown, expired, overlong]) {
      expect(res.status).toBe(404)
      expect(res.body).toEqual({ error: 'Not found' })
    }
  })
})

describe('invite revocation', () => {
  it('lists live links to the owner and kills a revoked one', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice)
    const viewerLink = await alice.agent.post(`/api/trips/${trip.id}/invites`).send({})
    const editorLink = await alice.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ role: 'editor', expiresInDays: 7 })

    const listed = await alice.agent.get(`/api/trips/${trip.id}/invites`)
    expect(listed.status).toBe(200)
    expect(listed.body.items.map((i: { code: string; role: string }) => [i.code, i.role])).toEqual([
      [editorLink.body.code, 'editor'],
      [viewerLink.body.code, 'viewer'],
    ])

    const revoked = await alice.agent.delete(
      `/api/trips/${trip.id}/invites/${viewerLink.body.code}`,
    )
    expect(revoked.status).toBe(204)
    // Twice is a 404: there is no longer a live link by that code.
    expect(
      (await alice.agent.delete(`/api/trips/${trip.id}/invites/${viewerLink.body.code}`)).status,
    ).toBe(404)

    const after = await alice.agent.get(`/api/trips/${trip.id}/invites`)
    expect(after.body.items).toHaveLength(1)
    expect((await request(app).get(`/api/invites/${viewerLink.body.code}`)).status).toBe(404)
    const bob = await registerUser('Bob')
    expect((await bob.agent.post(`/api/invites/${viewerLink.body.code}/accept`)).status).toBe(404)
    expect((await bob.agent.get('/api/trips')).body).toEqual([])
  })

  it('only lets the owner revoke, and only links of their own trip', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice)
    const other = await createTrip(alice, { name: 'Other' })
    const link = await alice.agent.post(`/api/trips/${trip.id}/invites`).send({})

    expect(
      (await alice.agent.delete(`/api/trips/${other.id}/invites/${link.body.code}`)).status,
    ).toBe(404)
    const { user: editor } = await joinAs(alice, trip.id, 'editor')
    expect(
      (await editor.agent.delete(`/api/trips/${trip.id}/invites/${link.body.code}`)).status,
    ).toBe(403)
  })
})
