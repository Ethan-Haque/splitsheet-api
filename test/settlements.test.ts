import { describe, expect, it } from 'vitest'
import { createTripWithGhosts, joinAs, registerUser, validExpense, type TestUser } from './helpers.js'
import type { TripJson, TripSummaryJson } from '../src/serialize.js'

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
      // The owner recorded a payment to themselves: nobody else to ask.
      status: 'confirmed',
      recordedBy: ownerId,
      confirmedAt: expect.any(String),
    })

    const trips = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(trips.find((t) => t.id === trip.id)!.settlements).toEqual([res.body])

    const del = await user.agent.delete(`/api/trips/${trip.id}/settlements/${res.body.id}`)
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
    const res = await user.agent.delete(`/api/trips/${trip.id}/members/${ghostIds[0]}`)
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
      status: 'confirmed',
      recordedBy: ownerId,
      confirmedAt: expect.any(String),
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

  it("404s for another trip's settlement id", async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const other = await registerUser()
    const {
      trip: otherTrip,
      ownerId: otherOwner,
      ghostIds: otherGhosts,
    } = await createTripWithGhosts(other)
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

describe('payment confirmation', () => {
  /** Owner plus an editor (Eddie) and a viewer (Vera) with accounts, and a ghost. */
  async function setup() {
    const owner = await registerUser('Olive')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(owner, 1)
    const editor = await joinAs(owner, trip.id, 'editor')
    const viewer = await joinAs(owner, trip.id, 'viewer')
    const t = `/api/trips/${trip.id}`
    const pay = (by: TestUser, from: string, to: string, amount = 30) =>
      by.agent.post(`${t}/settlements`).send({ from, to, date: '2026-07-04', amount })
    return { owner, ownerId, ghostId: ghostIds[0]!, editor, viewer, trip, t, pay }
  }

  it('asks the payee to confirm only when someone else recorded it', async () => {
    const { owner, ownerId, ghostId, editor, pay } = await setup()

    const toEditor = await pay(owner, ownerId, editor.memberId)
    expect(toEditor.body).toMatchObject({
      status: 'pending',
      recordedBy: ownerId,
      confirmedAt: null,
    })

    // The payee recorded it themselves.
    const self = await pay(editor.user, ownerId, editor.memberId)
    expect(self.body.status).toBe('confirmed')

    // A ghost has no account to confirm from.
    const toGhost = await pay(owner, ownerId, ghostId)
    expect(toGhost.body.status).toBe('confirmed')
  })

  it('lets only the payee confirm or dispute, whatever their role', async () => {
    const { owner, ownerId, editor, viewer, t, pay } = await setup()
    const toViewer = await pay(editor.user, editor.memberId, viewer.memberId)
    expect(toViewer.body.status).toBe('pending')
    const url = `${t}/settlements/${toViewer.body.id}`

    // Not the payee: neither the editor who paid nor the owner may answer.
    expect((await editor.user.agent.post(`${url}/confirm`)).status).toBe(403)
    expect((await owner.agent.post(`${url}/dispute`)).status).toBe(403)

    // The viewer cannot edit payments but can answer one made to them.
    const confirmed = await viewer.user.agent.post(`${url}/confirm`)
    expect(confirmed.status).toBe(200)
    expect(confirmed.body).toMatchObject({ status: 'confirmed', confirmedAt: expect.any(String) })

    const disputed = await viewer.user.agent.post(`${url}/dispute`)
    expect(disputed.body).toMatchObject({ status: 'disputed', confirmedAt: null })
    // Repeating the current answer changes nothing.
    expect((await viewer.user.agent.post(`${url}/dispute`)).body.status).toBe('disputed')

    expect((await viewer.user.agent.post(`${t}/settlements/${ownerId}/confirm`)).status).toBe(404)
  })

  it('re-asks after a change to who, how much or when, but not after a note edit', async () => {
    const { owner, ownerId, editor, t, pay } = await setup()
    const created = await pay(owner, ownerId, editor.memberId)
    const url = `${t}/settlements/${created.body.id}`
    await editor.user.agent.post(`${url}/confirm`)

    const noted = await owner.agent.patch(url).send({ note: 'e-transfer' })
    expect(noted.body.status).toBe('confirmed')

    const resized = await owner.agent.patch(url).send({ amount: 25 })
    expect(resized.body).toMatchObject({ status: 'pending', confirmedAt: null })

    // The payee correcting it themselves needs nobody's confirmation.
    const fixed = await editor.user.agent.patch(url).send({ amount: 30 })
    expect(fixed.body.status).toBe('confirmed')
  })

  it('takes a disputed payment out of the balances', async () => {
    const { owner, ownerId, editor, t, pay } = await setup()
    // Eddie owes Olive 50 for a dinner Olive paid; Eddie says he paid it back.
    await owner.agent
      .post(`${t}/expenses`)
      .send(validExpense(ownerId, [ownerId, editor.memberId], { amount: 100 }))
    const repaid = await pay(editor.user, editor.memberId, ownerId, 50)
    expect(repaid.body.status).toBe('pending')

    const myBalance = async () => {
      const rows = (await owner.agent.get('/api/trips?view=summary')).body as TripSummaryJson[]
      return rows[0]!.myBalance
    }
    // Pending still counts.
    expect(await myBalance()).toBe(0)
    await owner.agent.post(`${t}/settlements/${repaid.body.id}/dispute`)
    expect(await myBalance()).toBe(50)
    await owner.agent.post(`${t}/settlements/${repaid.body.id}/confirm`)
    expect(await myBalance()).toBe(0)
  })

  it('records confirmations in history, and undoing one makes it pending again', async () => {
    const { owner, ownerId, editor, t, pay } = await setup()
    const created = await pay(owner, ownerId, editor.memberId)
    const url = `${t}/settlements/${created.body.id}`
    await editor.user.agent.post(`${url}/confirm`)

    const items = (await owner.agent.get(`${t}/history`)).body.items as {
      id: string
      type: string
    }[]
    const entry = items.find((i) => i.type === 'settlement.confirmed')
    expect(entry).toBeDefined()
    expect((await owner.agent.post(`${t}/history/${entry!.id}/revert`)).status).toBe(200)

    const trip = (await owner.agent.get(t)).body as TripJson
    expect(trip.settlements[0]).toMatchObject({ status: 'pending', confirmedAt: null })
  })
})
