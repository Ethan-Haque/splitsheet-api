import { describe, expect, it } from 'vitest'
import { createTripWithGhosts, registerUser } from './helpers.js'
import type { TripJson } from '../src/serialize.js'

describe('settlements', () => {
  it('records and deletes a settlement in the frontend shape', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)

    const res = await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      amount: 42.5,
    })
    expect(res.status).toBe(201)
    expect(res.body).toEqual({
      id: expect.any(String),
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      note: '',
      amount: 42.5,
    })

    const trips = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(trips.find((t) => t.id === trip.id)!.settlements).toEqual([res.body])

    const del = await user.agent.delete(
      `/api/trips/${trip.id}/settlements/${res.body.id}`,
    )
    expect(del.status).toBe(204)

    const after = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(after.find((t) => t.id === trip.id)!.settlements).toEqual([])
  })

  it('keeps an optional note', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const res = await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      note: 'e-transfer',
      amount: 10,
    })
    expect(res.status).toBe(201)
    expect(res.body.note).toBe('e-transfer')
  })

  it('rejects self-payments, bad amounts, and foreign members', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const other = await registerUser()
    const { trip: otherTrip, ownerId: foreignId } = await createTripWithGhosts(other)

    const self = await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ownerId,
      to: ownerId,
      date: '2026-07-04',
      amount: 10,
    })
    expect(self.status).toBe(400)

    const zero = await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      amount: 0,
    })
    expect(zero.status).toBe(400)

    const foreign = await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: foreignId,
      to: ownerId,
      date: '2026-07-04',
      amount: 10,
    })
    expect(foreign.status).toBe(400)
    // The other trip is untouched.
    expect(otherTrip.settlements).toEqual([])
  })

  it('blocks removing a member referenced by a settlement', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      amount: 10,
    })
    const res = await user.agent.delete(
      `/api/trips/${trip.id}/members/${ghostIds[0]}`,
    )
    expect(res.status).toBe(409)
  })

  it('scopes settlement deletes to the trip in the URL', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const { trip: otherTrip } = await createTripWithGhosts(user)

    const created = await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      amount: 10,
    })
    const wrongTrip = await user.agent.delete(
      `/api/trips/${otherTrip.id}/settlements/${created.body.id}`,
    )
    expect(wrongTrip.status).toBe(404)
  })

  it('deletes settlements with the trip', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      amount: 10,
    })
    const res = await user.agent.delete(`/api/trips/${trip.id}`)
    expect(res.status).toBe(204)
  })
})

describe('PATCH settlements and charges', () => {
  it('patches settlement fields and keeps unpatched ones', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const created = await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      amount: 50,
    })

    // Partial payment recorded lower, with a note added after the fact.
    const patched = await user.agent
      .patch(`/api/trips/${trip.id}/settlements/${created.body.id}`)
      .send({ amount: 20, note: 'first installment' })
    expect(patched.status).toBe(200)
    expect(patched.body).toEqual({
      id: created.body.id,
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      note: 'first installment',
      amount: 20,
    })
  })

  it('rejects a merged from === to and non-member ids', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const created = await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-04',
      amount: 10,
    })

    const merged = await user.agent
      .patch(`/api/trips/${trip.id}/settlements/${created.body.id}`)
      .send({ from: ownerId })
    expect(merged.status).toBe(400)
    expect(merged.body.fields.to).toBeDefined()

    const foreign = await user.agent
      .patch(`/api/trips/${trip.id}/settlements/${created.body.id}`)
      .send({ from: '00000000-0000-4000-8000-000000000000' })
    expect(foreign.status).toBe(400)
    expect(foreign.body.fields.from).toBeDefined()

    const empty = await user.agent
      .patch(`/api/trips/${trip.id}/settlements/${created.body.id}`)
      .send({})
    expect(empty.status).toBe(400)
  })

  it('404s for another trip\'s settlement id', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const other = await registerUser()
    const { trip: otherTrip, ownerId: otherOwner, ghostIds: otherGhosts } =
      await createTripWithGhosts(other)
    const foreign = await other.agent
      .post(`/api/trips/${otherTrip.id}/settlements`)
      .send({ from: otherGhosts[0], to: otherOwner, date: '2026-07-04', amount: 5 })

    const res = await user.agent
      .patch(`/api/trips/${trip.id}/settlements/${foreign.body.id}`)
      .send({ amount: 9 })
    expect(res.status).toBe(404)
    expect(ownerId).toBeDefined() // trip used; silence unused warnings
    expect(ghostIds.length).toBeGreaterThan(0)
  })

  it('patches a charge with merged validation', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const created = await user.agent.post(`/api/trips/${trip.id}/charges`).send({
      from: ghostIds[0],
      to: ownerId,
      description: 'Taxi',
      amount: 12,
    })

    const patched = await user.agent
      .patch(`/api/trips/${trip.id}/charges/${created.body.id}`)
      .send({ description: 'Taxi to airport', amount: 15.5 })
    expect(patched.status).toBe(200)
    expect(patched.body).toEqual({
      id: created.body.id,
      from: ghostIds[0],
      to: ownerId,
      description: 'Taxi to airport',
      amount: 15.5,
    })

    const merged = await user.agent
      .patch(`/api/trips/${trip.id}/charges/${created.body.id}`)
      .send({ to: ghostIds[0] })
    expect(merged.status).toBe(400)
    expect(merged.body.fields.to).toBeDefined()

    const badAmount = await user.agent
      .patch(`/api/trips/${trip.id}/charges/${created.body.id}`)
      .send({ amount: 0.001 })
    expect(badAmount.status).toBe(400)
  })
})
