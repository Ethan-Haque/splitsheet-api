import { describe, expect, it } from 'vitest'
import { COVER_GRADIENTS } from '../src/constants.js'
import {
  createTrip,
  createTripWithGhosts,
  makeFriends,
  registerUser,
  validExpense,
} from './helpers.js'
import type { TripJson } from '../src/serialize.js'

describe('trips', () => {
  it('returns the exact frontend Trip JSON shape', async () => {
    const user = await registerUser('Maya')
    const created = await createTrip(user, {
      name: 'Amalfi Coast',
      location: 'Positano, Italy',
      startDate: '2026-06-12',
      endDate: '2026-06-16',
      status: 'active',
      ghostMembers: [{ name: 'Leo' }],
    })

    const res = await user.agent.get('/api/trips')
    expect(res.status).toBe(200)
    const trip = res.body[0] as TripJson

    // Exact key set — nothing extra leaks (internal timestamps, indexes).
    expect(Object.keys(trip).sort()).toEqual(
      [
        'id',
        'name',
        'location',
        'startDate',
        'endDate',
        'cover',
        'status',
        'currency',
        'currencyCode',
        'budget',
        'updatedAt',
        'people',
        'expenses',
        'charges',
        'settlements',
      ].sort(),
    )
    expect(trip).toMatchObject({
      id: created.id,
      name: 'Amalfi Coast',
      location: 'Positano, Italy',
      startDate: '2026-06-12',
      endDate: '2026-06-16',
      cover: COVER_GRADIENTS[0], // first trip cycles to index 0
      status: 'active',
      currency: '$',
    })
    expect(trip.people).toEqual([
      { id: expect.any(String), name: 'Maya', color: 1, userId: user.id, role: 'owner' },
      { id: expect.any(String), name: 'Leo', color: 2, userId: null, role: 'member' },
    ])
    expect(trip.expenses).toEqual([])
    expect(trip.charges).toEqual([])
  })

  it('creates a trip with linked friends and ghosts together', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')
    await makeFriends(maya, leo)

    const trip = await createTrip(maya, {
      memberUserIds: [leo.id],
      ghostMembers: [{ name: 'Sam' }],
    })
    expect(trip.people).toEqual([
      { id: expect.any(String), name: 'Maya', color: 1, userId: maya.id, role: 'owner' },
      { id: expect.any(String), name: 'Leo', color: 2, userId: leo.id, role: 'member' },
      { id: expect.any(String), name: 'Sam', color: 3, userId: null, role: 'member' },
    ])

    const leoTrips = (await leo.agent.get('/api/trips')).body as TripJson[]
    expect(leoTrips.map((t) => t.id)).toContain(trip.id)
  })

  it('rejects trip creation with non-friends or the creator in memberUserIds', async () => {
    const maya = await registerUser('Maya')
    const stranger = await registerUser('Stranger')

    const notFriend = await maya.agent.post('/api/trips').send({
      name: 'Nope',
      memberUserIds: [stranger.id],
    })
    expect(notFriend.status).toBe(400)
    expect(notFriend.body.fields.memberUserIds).toBeDefined()

    const self = await maya.agent.post('/api/trips').send({
      name: 'Nope',
      memberUserIds: [maya.id],
    })
    expect(self.status).toBe(400)
  })

  it('keeps trip membership when a friendship is removed', async () => {
    const maya = await registerUser('Maya')
    const leo = await registerUser('Leo')
    await makeFriends(maya, leo)
    const trip = await createTrip(maya, { memberUserIds: [leo.id] })

    await maya.agent.delete(`/api/friends/${leo.id}`)
    const leoTrips = (await leo.agent.get('/api/trips')).body as TripJson[]
    expect(leoTrips.map((t) => t.id)).toContain(trip.id)
  })

  it('cycles default covers and lists newest trip first', async () => {
    const user = await registerUser()
    await createTrip(user, { name: 'First' })
    await createTrip(user, { name: 'Second' })

    const res = await user.agent.get('/api/trips')
    expect(res.body.map((t: TripJson) => t.name)).toEqual(['Second', 'First'])
    expect(res.body.map((t: TripJson) => t.cover)).toEqual([COVER_GRADIENTS[1], COVER_GRADIENTS[0]])
  })

  it('patches trip fields including cover-by-class-string', async () => {
    const user = await registerUser()
    const trip = await createTrip(user)
    const res = await user.agent.patch(`/api/trips/${trip.id}`).send({
      name: 'Renamed',
      location: 'Kyoto, Japan',
      status: 'settled',
      cover: COVER_GRADIENTS[4],
      startDate: '2026-08-01',
      endDate: '2026-08-09',
      currencyCode: 'JPY',
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      name: 'Renamed',
      location: 'Kyoto, Japan',
      status: 'settled',
      cover: COVER_GRADIENTS[4],
      startDate: '2026-08-01',
      endDate: '2026-08-09',
      currency: '¥',
      currencyCode: 'JPY',
    })

    const bad = await user.agent.patch(`/api/trips/${trip.id}`).send({ currencyCode: 'ZZZ' })
    expect(bad.status).toBe(400)
  })

  it('round-trips overall and per-category budgets, and clears them', async () => {
    const user = await registerUser()
    const created = await createTrip(user, {
      budget: 1500,
      categoryBudgets: { Lodging: 800, Food: 300 },
    })
    expect(created.budget).toBe(1500)
    expect(created.categoryBudgets).toEqual({ Lodging: 800, Food: 300 })

    // A category cap of 0 is dropped rather than stored.
    const patched = await user.agent.patch(`/api/trips/${created.id}`).send({
      budget: 2000,
      categoryBudgets: { Lodging: 900 },
    })
    expect(patched.status).toBe(200)
    expect(patched.body.budget).toBe(2000)
    expect(patched.body.categoryBudgets).toEqual({ Lodging: 900 })

    // Null budget clears it; an empty category map drops the key entirely.
    const cleared = await user.agent
      .patch(`/api/trips/${created.id}`)
      .send({ budget: null, categoryBudgets: {} })
    expect(cleared.status).toBe(200)
    expect(cleared.body.budget).toBeNull()
    expect(cleared.body.categoryBudgets).toBeUndefined()

    const negative = await user.agent
      .patch(`/api/trips/${created.id}`)
      .send({ budget: -5 })
    expect(negative.status).toBe(400)
  })

  it('deletes a trip with all its expenses and charges', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, ghostIds[0]!]))
    await user.agent
      .post(`/api/trips/${trip.id}/charges`)
      .send({ from: ownerId, to: ghostIds[0], description: 'IOU', amount: 12 })

    const res = await user.agent.delete(`/api/trips/${trip.id}`)
    expect(res.status).toBe(204)
    expect((await user.agent.get('/api/trips')).body).toEqual([])
  })

  it('creates and deletes direct charges in the frontend shape', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)

    const created = await user.agent.post(`/api/trips/${trip.id}/charges`).send({
      from: ghostIds[0],
      to: ownerId,
      description: 'Covered your spa treatment',
      amount: 65,
    })
    expect(created.status).toBe(201)
    expect(created.body).toEqual({
      id: expect.any(String),
      from: ghostIds[0],
      to: ownerId,
      description: 'Covered your spa treatment',
      amount: 65,
    })

    const del = await user.agent.delete(`/api/trips/${trip.id}/charges/${created.body.id}`)
    expect(del.status).toBe(204)
    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(reloaded!.charges).toEqual([])
  })
})
