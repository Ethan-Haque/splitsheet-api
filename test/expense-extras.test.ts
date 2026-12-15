import { describe, expect, it } from 'vitest'
import { computeBalances, round2 } from '../src/balances.js'
import { createTripWithGhosts, registerUser, validExpense } from './helpers.js'
import type { TripJson } from '../src/serialize.js'

async function load(user: Awaited<ReturnType<typeof registerUser>>, tripId: string) {
  return (await user.agent.get(`/api/trips/${tripId}`)).body as TripJson
}

describe('itemized expenses', () => {
  it('stores the items beside an exact split and leaves balances to the split', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 1)
    const g = ghostIds[0]!
    const items = {
      lines: [
        { name: 'Pasta', amount: 20, people: [ownerId] },
        { name: 'Wine', amount: 30, people: [ownerId, g] },
      ],
      tax: 5,
      tip: 0,
    }
    const res = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, [ownerId, g], {
        amount: 55,
        splitMode: 'exact',
        splits: { [ownerId]: 38.5, [g]: 16.5 },
        items,
      }),
    )
    expect(res.status).toBe(201)
    expect(res.body.items).toEqual(items)

    const reloaded = await load(user, trip.id)
    expect(reloaded.expenses[0]!.items).toEqual(items)
    const balances = computeBalances(reloaded)
    expect(round2(balances[g]!)).toBe(-16.5)
  })

  it('rejects items that miss the total, leave the participants, or ride a non-exact split', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 2)
    const [a, b] = ghostIds as [string, string]
    const base = validExpense(ownerId, [ownerId, a], {
      amount: 10,
      splitMode: 'exact',
      splits: { [ownerId]: 5, [a]: 5 },
    })
    const post = (body: Record<string, unknown>) =>
      user.agent.post(`/api/trips/${trip.id}/expenses`).send(body)

    const short = await post({
      ...base,
      items: { lines: [{ name: 'x', amount: 9, people: [ownerId, a] }], tax: 0, tip: 0 },
    })
    expect(short.status).toBe(400)

    const outsider = await post({
      ...base,
      items: { lines: [{ name: 'x', amount: 10, people: [b] }], tax: 0, tip: 0 },
    })
    expect(outsider.status).toBe(400)

    const equal = await post({
      ...validExpense(ownerId, [ownerId, a], { amount: 10 }),
      items: { lines: [{ name: 'x', amount: 10, people: [ownerId, a] }], tax: 0, tip: 0 },
    })
    expect(equal.status).toBe(400)
  })

  it('drops the items when a patch changes the split without resending them', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 1)
    const g = ghostIds[0]!
    const created = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, [ownerId, g], {
        amount: 10,
        splitMode: 'exact',
        splits: { [ownerId]: 4, [g]: 6 },
        items: {
          lines: [
            { name: 'a', amount: 4, people: [ownerId] },
            { name: 'b', amount: 6, people: [g] },
          ],
        },
      }),
    )
    const url = `/api/trips/${trip.id}/expenses/${created.body.id}`

    const renamed = await user.agent.patch(url).send({ description: 'Lunch' })
    expect(renamed.body.items).toBeDefined()

    const resplit = await user.agent.patch(url).send({ splitMode: 'equal', splits: {} })
    expect(resplit.status).toBe(200)
    expect(resplit.body.items).toBeUndefined()
  })
})

describe('foreign-currency expenses', () => {
  it('stores the original amount and rate; balances use the converted amount', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 1)
    const g = ghostIds[0]!
    const res = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, [ownerId, g], {
        amount: 58.12,
        original: { amount: 40, currency: 'EUR', rate: 1.453 },
      }),
    )
    expect(res.status).toBe(201)
    expect(res.body.original).toEqual({ amount: 40, currency: 'EUR', rate: 1.453 })

    const reloaded = await load(user, trip.id)
    expect(round2(computeBalances(reloaded)[g]!)).toBe(-29.06)
  })

  it('rejects an amount that is not the original at the rate', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)
    const res = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, [ownerId], {
        amount: 50,
        original: { amount: 40, currency: 'EUR', rate: 1.453 },
      }),
    )
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toMatch(/at this rate/)
  })

  it('checks itemized foreign bills against the original amount', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 1)
    const g = ghostIds[0]!
    const res = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, [ownerId, g], {
        amount: 20,
        splitMode: 'exact',
        splits: { [ownerId]: 10, [g]: 10 },
        original: { amount: 10, currency: 'EUR', rate: 2 },
        items: { lines: [{ name: 'Menu', amount: 10, people: [ownerId, g] }] },
      }),
    )
    expect(res.status).toBe(201)
    expect(res.body.items.lines[0].amount).toBe(10)
  })

  it('clears the original when only the amount is patched, and undo brings it back', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)
    const t = `/api/trips/${trip.id}`
    const created = await user.agent.post(`${t}/expenses`).send(
      validExpense(ownerId, [ownerId], {
        amount: 20,
        original: { amount: 10, currency: 'EUR', rate: 2 },
      }),
    )
    const patched = await user.agent
      .patch(`${t}/expenses/${created.body.id}`)
      .send({ amount: 25 })
    expect(patched.body.original).toBeUndefined()

    const entries = (await user.agent.get(`${t}/history`)).body.items as {
      id: string
      type: string
    }[]
    const update = entries.find((e) => e.type === 'expense.updated')!
    expect((await user.agent.post(`${t}/history/${update.id}/revert`)).status).toBe(200)
    expect((await load(user, trip.id)).expenses[0]).toEqual(created.body)
  })
})
