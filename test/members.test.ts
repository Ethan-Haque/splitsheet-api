import { describe, expect, it } from 'vitest'
import {
  createTrip,
  createTripWithGhosts,
  makeFriends,
  registerUser,
  validExpense,
} from './helpers.js'
import type { TripJson } from '../src/serialize.js'

describe('trip members', () => {
  it('adds ghost members with auto-cycled colors', async () => {
    const user = await registerUser('Maya')
    const trip = await createTrip(user)

    const leo = await user.agent.post(`/api/trips/${trip.id}/members`).send({ name: 'Leo' })
    expect(leo.status).toBe(201)
    expect(leo.body).toEqual({
      id: expect.any(String),
      name: 'Leo',
      color: 2,
      userId: null,
      role: 'member',
    })

    const priya = await user.agent
      .post(`/api/trips/${trip.id}/members`)
      .send({ name: 'Priya', color: 5 })
    expect(priya.body.color).toBe(5)

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(reloaded!.people.map((p) => p.name)).toEqual(['Maya', 'Leo', 'Priya'])
  })

  it('adds a friend as a linked member by userId', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')
    await makeFriends(maya, leo)
    const trip = await createTrip(maya)

    const res = await maya.agent
      .post(`/api/trips/${trip.id}/members`)
      .send({ userId: leo.id })
    expect(res.status).toBe(201)
    expect(res.body).toEqual({
      id: expect.any(String),
      name: 'Leo',
      color: 2,
      userId: leo.id,
      role: 'member',
    })

    // The linked member now sees the trip themselves.
    const leoTrips = (await leo.agent.get('/api/trips')).body as TripJson[]
    expect(leoTrips.map((t) => t.id)).toContain(trip.id)
  })

  it('refuses linked members who are not friends or already on the trip', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')
    const stranger = await registerUser('Stranger')
    await makeFriends(maya, leo)
    const trip = await createTrip(maya)

    const notFriend = await maya.agent
      .post(`/api/trips/${trip.id}/members`)
      .send({ userId: stranger.id })
    expect(notFriend.status).toBe(400)
    expect(notFriend.body.fields.userId).toBeDefined()

    await maya.agent.post(`/api/trips/${trip.id}/members`).send({ userId: leo.id })
    const again = await maya.agent
      .post(`/api/trips/${trip.id}/members`)
      .send({ userId: leo.id })
    expect(again.status).toBe(409)
  })

  it('rejects bodies with both or neither of name and userId', async () => {
    const user = await registerUser()
    const trip = await createTrip(user)
    const both = await user.agent
      .post(`/api/trips/${trip.id}/members`)
      .send({ name: 'Leo', userId: '00000000-0000-4000-8000-000000000000' })
    expect(both.status).toBe(400)
    const neither = await user.agent.post(`/api/trips/${trip.id}/members`).send({})
    expect(neither.status).toBe(400)
  })

  it('reuses freed colors instead of blindly cycling', async () => {
    const user = await registerUser()
    const { trip, ghostIds } = await createTripWithGhosts(user, 2) // colors 1,2,3
    await user.agent.delete(`/api/trips/${trip.id}/members/${ghostIds[0]}`) // frees 2
    const res = await user.agent
      .post(`/api/trips/${trip.id}/members`)
      .send({ name: 'Newcomer' })
    expect(res.body.color).toBe(2)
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
