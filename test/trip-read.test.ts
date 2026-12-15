import { describe, expect, it } from 'vitest'
import { computeBalances, round2 } from '../src/balances.js'
import {
  createTrip,
  createTripWithGhosts,
  registerUser,
  validExpense,
  type TestUser,
} from './helpers.js'
import type { TripJson, TripSummaryJson } from '../src/serialize.js'

async function getTrip(user: TestUser, tripId: string): Promise<TripJson> {
  const res = await user.agent.get(`/api/trips/${tripId}`)
  expect(res.status).toBe(200)
  return res.body as TripJson
}

/** Polls with ?since and returns the body ({unchanged} or a full trip). */
async function poll(user: TestUser, tripId: string, since: string) {
  const res = await user.agent.get(`/api/trips/${tripId}?since=${encodeURIComponent(since)}`)
  expect(res.status).toBe(200)
  return res.body as { unchanged?: boolean; updatedAt: string }
}

describe('GET /api/trips/:tripId', () => {
  it('returns the same full shape as the list', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, ghostIds[0]!]))

    const single = await getTrip(user, trip.id)
    const list = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(single).toEqual(list.find((t) => t.id === trip.id))
    expect(single.expenses).toHaveLength(1)
    expect(typeof single.updatedAt).toBe('string')
  })

  it('404s for non-members and malformed ids', async () => {
    const owner = await registerUser()
    const outsider = await registerUser()
    const trip = await createTrip(owner)

    expect((await outsider.agent.get(`/api/trips/${trip.id}`)).status).toBe(404)
    expect((await owner.agent.get('/api/trips/not-a-uuid')).status).toBe(404)
  })

  it('?since returns unchanged until a child mutation touches the trip', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    let { updatedAt } = await getTrip(user, trip.id)

    expect(await poll(user, trip.id, updatedAt)).toEqual({
      unchanged: true,
      updatedAt,
    })
    // Garbage since-values fall back to the full payload.
    const garbage = await user.agent.get(`/api/trips/${trip.id}?since=banana`)
    expect(garbage.body.unchanged).toBeUndefined()

    // Each mutation kind must bump updatedAt so pollers see it.
    const mutations: (() => Promise<unknown>)[] = [
      () =>
        user.agent
          .post(`/api/trips/${trip.id}/expenses`)
          .send(validExpense(ownerId, [ownerId, ghostIds[0]!])),
      () =>
        user.agent
          .post(`/api/trips/${trip.id}/charges`)
          .send({ from: ghostIds[0], to: ownerId, description: 'IOU', amount: 5 }),
      () =>
        user.agent.post(`/api/trips/${trip.id}/settlements`).send({
          from: ghostIds[0],
          to: ownerId,
          date: '2026-07-03',
          amount: 5,
        }),
      () => user.agent.post(`/api/trips/${trip.id}/members`).send({ name: 'New Ghost' }),
    ]
    for (const mutate of mutations) {
      await mutate()
      const body = await poll(user, trip.id, updatedAt)
      expect(body.unchanged).toBeUndefined()
      expect(new Date(body.updatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(updatedAt).getTime(),
      )
      updatedAt = body.updatedAt
      expect(await poll(user, trip.id, updatedAt)).toMatchObject({ unchanged: true })
    }

    // Deletes count too.
    const withData = await getTrip(user, trip.id)
    await user.agent.delete(`/api/trips/${trip.id}/expenses/${withData.expenses[0]!.id}`)
    expect((await poll(user, trip.id, updatedAt)).unchanged).toBeUndefined()
  })

  it('bumps updatedAt when an invite is accepted', async () => {
    const owner = await registerUser()
    const joiner = await registerUser('Joiner')
    const trip = await createTrip(owner)
    const { updatedAt } = await getTrip(owner, trip.id)

    const invite = await owner.agent.post(`/api/trips/${trip.id}/invites`).send({})
    expect(invite.status).toBe(201)
    const accept = await joiner.agent.post(`/api/invites/${invite.body.code}/accept`)
    expect(accept.status).toBe(200)

    expect((await poll(owner, trip.id, updatedAt)).unchanged).toBeUndefined()
  })
})

describe('GET /api/trips?view=summary', () => {
  it('returns slim rows whose balances match the frontend math', async () => {
    const user = await registerUser('Maya')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 2)

    // Cover every split mode plus charges and settlements.
    await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, ...ghostIds], { amount: 100 }))
    await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ghostIds[0]!, [ownerId, ...ghostIds], {
        amount: 45.5,
        splitMode: 'shares',
        splits: { [ownerId]: 2, [ghostIds[0]!]: 1, [ghostIds[1]!]: 1 },
      }),
    )
    await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, [ownerId, ghostIds[1]!], {
        amount: 30,
        splitMode: 'exact',
        splits: { [ownerId]: 12.5, [ghostIds[1]!]: 17.5 },
      }),
    )
    await user.agent
      .post(`/api/trips/${trip.id}/charges`)
      .send({ from: ghostIds[0], to: ownerId, description: 'IOU', amount: 10 })
    await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[1],
      to: ownerId,
      date: '2026-07-04',
      amount: 20,
    })

    const res = await user.agent.get('/api/trips?view=summary')
    expect(res.status).toBe(200)
    const [summary] = res.body as TripSummaryJson[]

    expect(Object.keys(summary!).sort()).toEqual(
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
        'total',
        'entries',
        'myMemberId',
        'myBalance',
        'balances',
      ].sort(),
    )

    // Crown-jewel parity check: the server's number equals running the
    // frontend's computeBalances over the fat payload.
    const full = await getTrip(user, trip.id)
    const expected = round2(computeBalances(full)[ownerId] ?? 0)
    expect(summary!.myBalance).toBe(expected)
    expect(summary!.myMemberId).toBe(ownerId)
    // Every member's balance rides along for the dashboard's settle-up plan.
    const allBalances = computeBalances(full)
    expect(summary!.balances).toEqual(
      Object.fromEntries(full.people.map((p) => [p.id, round2(allBalances[p.id] ?? 0)])),
    )
    expect(summary!.balances[ownerId]).toBe(summary!.myBalance)
    expect(summary!.total).toBe(round2(100 + 45.5 + 30))
    expect(summary!.entries).toBe(3)
    expect(summary!.people).toEqual(full.people)
  })

  it('returns an empty list for a user with no trips', async () => {
    const user = await registerUser()
    const res = await user.agent.get('/api/trips?view=summary')
    expect(res.status).toBe(200)
    expect(res.body).toEqual([])
  })
})
