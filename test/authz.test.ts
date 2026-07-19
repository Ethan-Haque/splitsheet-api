import { describe, expect, it } from 'vitest'
import { createTrip, createTripWithGhosts, registerUser, validExpense } from './helpers.js'

describe('authorization boundaries', () => {
  it('gives a non-member 404 (not 403) on every trip-scoped route', async () => {
    const alice = await registerUser('Alice')
    const { trip, ownerId } = await createTripWithGhosts(alice)
    const bob = await registerUser('Bob')

    // Thunks: each supertest request spins up its own ephemeral server, so
    // build them one at a time instead of all upfront.
    const attempts = [
      () => bob.agent.patch(`/api/trips/${trip.id}`).send({ name: 'Hijacked' }),
      () => bob.agent.delete(`/api/trips/${trip.id}`),
      () => bob.agent.post(`/api/trips/${trip.id}/members`).send({ name: 'Eve' }),
      () => bob.agent.post(`/api/trips/${trip.id}/expenses`).send(validExpense(ownerId, [ownerId])),
      () =>
        bob.agent
          .post(`/api/trips/${trip.id}/expenses/bulk`)
          .send([validExpense(ownerId, [ownerId])]),
      () =>
        bob.agent
          .post(`/api/trips/${trip.id}/charges`)
          .send({ from: ownerId, to: ownerId, description: 'x', amount: 1 }),
      () =>
        bob.agent
          .post(`/api/trips/${trip.id}/settlements`)
          .send({ from: ownerId, to: ownerId, date: '2026-07-02', amount: 1 }),
      () => bob.agent.post(`/api/trips/${trip.id}/invites`).send({}),
    ]
    for (const attempt of attempts) {
      const res = await attempt()
      expect(res.status).toBe(404)
      expect(res.body).toEqual({ error: 'Not found' })
    }

    // And the trip is untouched / not in Bob's list.
    const bobTrips = await bob.agent.get('/api/trips')
    expect(bobTrips.body).toEqual([])
    const aliceTrips = await alice.agent.get('/api/trips')
    expect(aliceTrips.body[0].name).toBe('Test Trip')
  })

  it('404s on unknown and malformed trip ids', async () => {
    const user = await registerUser()
    const unknown = await user.agent
      .patch('/api/trips/00000000-0000-4000-8000-000000000000')
      .send({ name: 'x' })
    expect(unknown.status).toBe(404)
    const malformed = await user.agent.patch('/api/trips/t1').send({ name: 'x' })
    expect(malformed.status).toBe(404)
  })

  it('lets only the owner delete a trip (member gets 403)', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice)
    const invite = await alice.agent.post(`/api/trips/${trip.id}/invites`).send({})
    const bob = await registerUser('Bob')
    await bob.agent.post(`/api/invites/${invite.body.code}/accept`)

    const denied = await bob.agent.delete(`/api/trips/${trip.id}`)
    expect(denied.status).toBe(403)

    const allowed = await alice.agent.delete(`/api/trips/${trip.id}`)
    expect(allowed.status).toBe(204)
  })

  it('scopes expense and charge deletes to the trip in the URL', async () => {
    const alice = await registerUser('Alice')
    const { trip, ownerId } = await createTripWithGhosts(alice)
    const otherTrip = await createTrip(alice, { name: 'Other' })

    const expense = await alice.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId]))
    expect(expense.status).toBe(201)

    // Same owner, wrong trip in the path → 404, row survives.
    const wrongTrip = await alice.agent.delete(
      `/api/trips/${otherTrip.id}/expenses/${expense.body.id}`,
    )
    expect(wrongTrip.status).toBe(404)
    const trips = await alice.agent.get('/api/trips')
    const reloaded = trips.body.find((t: { id: string }) => t.id === trip.id)
    expect(reloaded.expenses).toHaveLength(1)
  })
})
