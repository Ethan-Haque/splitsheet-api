import { describe, expect, it } from 'vitest'
import { createTrip, createTripWithGhosts, registerUser, validExpense } from './helpers.js'
import type { TripJson } from '../src/serialize.js'

describe('trip members', () => {
  it('adds ghost members with auto-cycled colors', async () => {
    const user = await registerUser('Maya')
    const trip = await createTrip(user)

    const leo = await user.agent.post(`/api/trips/${trip.id}/members`).send({ name: 'Leo' })
    expect(leo.status).toBe(201)
    expect(leo.body).toEqual({ id: expect.any(String), name: 'Leo', color: 2 })

    const priya = await user.agent
      .post(`/api/trips/${trip.id}/members`)
      .send({ name: 'Priya', color: 5 })
    expect(priya.body.color).toBe(5)

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(reloaded!.people.map((p) => p.name)).toEqual(['Maya', 'Leo', 'Priya'])
  })

  it('refuses to remove a member referenced as payer, participant, or charge party', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 3)
    const [payer, participant, chargee] = ghostIds as [string, string, string]

    await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(payer, [participant]))
    await user.agent
      .post(`/api/trips/${trip.id}/charges`)
      .send({ from: ownerId, to: chargee, description: 'IOU', amount: 5 })

    for (const memberId of [payer, participant, chargee]) {
      const res = await user.agent.delete(`/api/trips/${trip.id}/members/${memberId}`)
      expect(res.status).toBe(409)
    }
  })

  it('removes an unreferenced ghost member', async () => {
    const user = await registerUser()
    const { trip, ghostIds } = await createTripWithGhosts(user, 1)
    const res = await user.agent.delete(`/api/trips/${trip.id}/members/${ghostIds[0]}`)
    expect(res.status).toBe(204)
    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(reloaded!.people).toHaveLength(1)
  })

  it('never removes the owner, and 404s on unknown members', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user, 1)
    expect(
      (await user.agent.delete(`/api/trips/${trip.id}/members/${ownerId}`)).status,
    ).toBe(409)
    expect(
      (
        await user.agent.delete(
          `/api/trips/${trip.id}/members/00000000-0000-4000-8000-000000000000`,
        )
      ).status,
    ).toBe(404)
  })
})
