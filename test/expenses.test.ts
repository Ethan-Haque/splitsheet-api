import { describe, expect, it } from 'vitest'
import { BALANCE_EPSILON, computeBalances, round2 } from './frontend-math.js'
import { createTripWithGhosts, registerUser, validExpense } from './helpers.js'
import type { TripJson } from '../src/serialize.js'

describe('expenses', () => {
  it('creates an expense whose payer is not a participant', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 2)

    const res = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, ghostIds, { amount: 80 }))
    expect(res.status).toBe(201)
    expect(res.body).toEqual({
      id: expect.any(String),
      date: '2026-07-02',
      description: 'Group dinner',
      category: 'Food',
      paidBy: ownerId,
      amount: 80,
      participants: ghostIds,
    })

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    const balances = computeBalances(reloaded!)
    expect(round2(balances[ownerId]!)).toBe(80) // payer credited in full
    expect(round2(balances[ghostIds[0]!]!)).toBe(-40)
    expect(round2(balances[ghostIds[1]!]!)).toBe(-40)
  })

  it('survives the frontend rounding rules for a 100.00 three-way split', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 2)
    const participants = [ownerId, ...ghostIds]

    const res = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, participants, { amount: 100.0 }))
    // Only the total is stored — shares stay derived, so the float comes
    // back exactly and computeBalances nets out within BALANCE_EPSILON.
    expect(res.body.amount).toBe(100)

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    const balances = computeBalances(reloaded!)
    expect(balances[ownerId]).toBeCloseTo(100 - 100 / 3, 10)
    const net = Object.values(balances).reduce((s, v) => s + v, 0)
    expect(Math.abs(net)).toBeLessThan(BALANCE_EPSILON)
  })

  it('rounds submitted amounts to cents server-side', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)
    const res = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId], { amount: 10.005 }))
    expect(res.status).toBe(201)
    expect(res.body.amount).toBe(10.01)
  })

  it('bulk create is atomic: one bad row rolls back all', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const good = () => validExpense(ownerId, [ownerId, ghostIds[0]!])

    // Row 1 is valid; row 2 references a member of no trip → tx-time failure.
    const res = await user.agent.post(`/api/trips/${trip.id}/expenses/bulk`).send([
      good(),
      { ...good(), paidBy: '00000000-0000-4000-8000-000000000000' },
      good(),
    ])
    expect(res.status).toBe(400)
    expect(res.body.fields['1.paidBy']).toBeDefined()

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(reloaded!.expenses).toEqual([]) // nothing inserted
  })

  it('bulk create inserts every row on success (CSV import confirm)', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const rows = [10.5, 22.25, 8].map((amount, i) =>
      validExpense(ownerId, [ownerId, ghostIds[0]!], {
        amount,
        description: `Imported row ${i + 1}`,
      }),
    )
    const res = await user.agent.post(`/api/trips/${trip.id}/expenses/bulk`).send(rows)
    expect(res.status).toBe(201)
    expect(res.body).toHaveLength(3)
    expect(res.body.map((e: { amount: number }) => e.amount)).toEqual([10.5, 22.25, 8])
  })

  it('edits an expense, replacing participants atomically', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 2)
    const created = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId]))

    const patched = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ amount: 45.5, participants: ghostIds, paidBy: ghostIds[0] })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({
      id: created.body.id,
      amount: 45.5,
      paidBy: ghostIds[0],
      participants: ghostIds,
      description: 'Group dinner', // untouched fields preserved
    })

    const bad = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ participants: [] })
    expect(bad.status).toBe(400)
  })

  it('deletes an expense', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)
    const created = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId]))

    const del = await user.agent.delete(
      `/api/trips/${trip.id}/expenses/${created.body.id}`,
    )
    expect(del.status).toBe(204)
    const again = await user.agent.delete(
      `/api/trips/${trip.id}/expenses/${created.body.id}`,
    )
    expect(again.status).toBe(404)
    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(reloaded!.expenses).toEqual([])
  })
})
