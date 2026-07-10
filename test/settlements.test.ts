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
