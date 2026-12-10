import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TripJson } from '../src/serialize.js'
import {
  app,
  createTripWithGhosts,
  joinAs,
  registerUser,
  validExpense,
  type TestUser,
} from './helpers.js'
import { connectSse } from './sse-helper.js'

type HistoryItem = {
  id: string
  type: string
  description?: string
  of?: { type: string; actorName: string; description?: string }
  position?: 'after' | 'before'
  redo?: true
  superseded: { kind: string; actorName: string; byActivityId: string } | null
  revertible: boolean
  restorable: boolean
  changes: { entity: string; id: string; before: unknown; after: unknown }[]
}

async function history(user: TestUser, tripId: string): Promise<HistoryItem[]> {
  const res = await user.agent.get(`/api/trips/${tripId}/history`)
  expect(res.status).toBe(200)
  return res.body.items as HistoryItem[]
}

async function load(user: TestUser, tripId: string): Promise<TripJson> {
  const res = await user.agent.get(`/api/trips/${tripId}`)
  expect(res.status).toBe(200)
  return res.body as TripJson
}

/** What a restore must bring back exactly; updatedAt always moves. */
function contents(trip: TripJson) {
  const { updatedAt: _u, ...rest } = trip
  return rest
}

describe('revision history', () => {
  it('undoes an add, an edit and a delete, keeping ids and splits', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(owner)
    const t = `/api/trips/${trip.id}`
    const g = ghostIds[0]!

    const created = await owner.agent.post(`${t}/expenses`).send(
      validExpense(ownerId, [ownerId, g], {
        amount: 30,
        splitMode: 'shares',
        splits: { [ownerId]: 1, [g]: 2 },
      }),
    )
    const original = created.body
    await owner.agent.patch(`${t}/expenses/${original.id}`).send({
      amount: 300,
      description: 'Griefed',
      participants: [ownerId],
      splits: { [ownerId]: 1 },
    })
    const edited = (await load(owner, trip.id)).expenses[0]
    await owner.agent.delete(`${t}/expenses/${original.id}`)

    const [deleted, updated, added] = await history(owner, trip.id)
    expect([deleted!.type, updated!.type, added!.type]).toEqual([
      'expense.deleted',
      'expense.updated',
      'expense.added',
    ])
    expect(deleted!.revertible).toBe(true)

    // Undo the delete: the edited expense is back under its own id.
    expect((await owner.agent.post(`${t}/history/${deleted!.id}/revert`)).status).toBe(200)
    expect((await load(owner, trip.id)).expenses).toEqual([edited])

    // Undo the edit: the original amount, payer split and description return.
    expect((await owner.agent.post(`${t}/history/${updated!.id}/revert`)).status).toBe(200)
    expect((await load(owner, trip.id)).expenses).toEqual([original])

    // Undo the add.
    expect((await owner.agent.post(`${t}/history/${added!.id}/revert`)).status).toBe(200)
    expect((await load(owner, trip.id)).expenses).toEqual([])
  })

  it('undoes a whole bulk import at once', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    const rows = [1, 2, 3].map((n) =>
      validExpense(ownerId, [ownerId], { description: `Row ${n}`, amount: n }),
    )
    await owner.agent.post(`/api/trips/${trip.id}/expenses/bulk`).send(rows)
    const [imported] = await history(owner, trip.id)
    expect(imported!.changes).toHaveLength(3)

    await owner.agent.post(`/api/trips/${trip.id}/history/${imported!.id}/revert`)
    expect((await load(owner, trip.id)).expenses).toEqual([])
  })

  it('restores the whole sheet to a point before an editor griefed it', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(owner)
    const t = `/api/trips/${trip.id}`
    const g = ghostIds[0]!
    const keep = await owner.agent
      .post(`${t}/expenses`)
      .send(validExpense(ownerId, [ownerId, g], { description: 'Hotel', amount: 400 }))
    await owner.agent
      .post(`${t}/charges`)
      .send({ from: g, to: ownerId, description: 'Tickets', amount: 25 })
    await owner.agent
      .post(`${t}/settlements`)
      .send({ from: g, to: ownerId, date: '2026-07-03', amount: 10 })
    const { user: griefer, memberId: grieferId } = await joinAs(owner, trip.id, 'editor')
    const goodState = await load(owner, trip.id)
    const [point] = await history(owner, trip.id)

    // The griefing: edits, deletes, a new placeholder with money on it.
    await griefer.agent.patch(`${t}/expenses/${keep.body.id}`).send({ amount: 1, paidBy: g })
    for (const c of goodState.charges) await griefer.agent.delete(`${t}/charges/${c.id}`)
    for (const s of goodState.settlements) await griefer.agent.delete(`${t}/settlements/${s.id}`)
    const fake = await griefer.agent.post(`${t}/members`).send({ name: 'Fake' })
    await griefer.agent
      .post(`${t}/expenses`)
      .send(validExpense(fake.body.id, [fake.body.id, ownerId], { amount: 999 }))
    // The owner kicks the griefer out, then renames the trip.
    expect((await owner.agent.delete(`${t}/members/${grieferId}`)).status).toBe(204)
    await owner.agent.patch(t).send({ name: 'Renamed later' })

    const restored = await owner.agent.post(`${t}/history/restore`).send({ activityId: point!.id })
    expect(restored.status).toBe(200)

    // Money, people and the trip itself are back; the removed griefer stays out.
    const now = await load(owner, trip.id)
    const expected = contents(goodState)
    expected.people = expected.people.filter((p) => p.id !== grieferId)
    expect(contents(now)).toEqual(expected)
    expect((await griefer.agent.get(t)).status).toBe(404)

    // And the restore is itself one undoable entry.
    const [entry] = await history(owner, trip.id)
    expect(entry!.type).toBe('history.restored')
    await owner.agent.post(`${t}/history/${entry!.id}/revert`)
    const undone = await load(owner, trip.id)
    expect(undone.name).toBe('Renamed later')
    expect(undone.expenses.map((e) => e.amount).sort()).toEqual([1, 999])
  })

  it('refuses to undo a change that was edited again, and offers restoring before it', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    const t = `/api/trips/${trip.id}`
    const e = await owner.agent.post(`${t}/expenses`).send(validExpense(ownerId, [ownerId]))
    await owner.agent.patch(`${t}/expenses/${e.body.id}`).send({ amount: 50 })
    await owner.agent.patch(`${t}/expenses/${e.body.id}`).send({ amount: 70 })
    const [, firstEdit] = await history(owner, trip.id)

    const refused = await owner.agent.post(`${t}/history/${firstEdit!.id}/revert`)
    expect(refused.status).toBe(409)
    expect(refused.body.fields).toEqual({ history: 'changed_since' })
    expect((await load(owner, trip.id)).expenses[0]!.amount).toBe(70)

    const before = await owner.agent
      .post(`${t}/history/restore`)
      .send({ activityId: firstEdit!.id, position: 'before' })
    expect(before.status).toBe(200)
    expect((await load(owner, trip.id)).expenses[0]!.amount).toBe(90)
  })

  it('undoes an undo', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    const t = `/api/trips/${trip.id}`
    const e = await owner.agent.post(`${t}/expenses`).send(validExpense(ownerId, [ownerId]))
    await owner.agent.delete(`${t}/expenses/${e.body.id}`)
    const [deleted] = await history(owner, trip.id)
    await owner.agent.post(`${t}/history/${deleted!.id}/revert`)
    expect((await load(owner, trip.id)).expenses).toHaveLength(1)

    const [undo] = await history(owner, trip.id)
    expect(undo!.type).toBe('history.reverted')
    expect((await owner.agent.post(`${t}/history/${undo!.id}/revert`)).status).toBe(200)
    expect((await load(owner, trip.id)).expenses).toEqual([])
  })

  it('never undoes a join or a role change', async () => {
    const owner = await registerUser('Olive')
    const { trip } = await createTripWithGhosts(owner)
    const t = `/api/trips/${trip.id}`
    const { memberId } = await joinAs(owner, trip.id, 'viewer')
    await owner.agent.patch(`${t}/members/${memberId}`).send({ role: 'editor' })
    const [roleChange, joined, created] = await history(owner, trip.id)
    expect([roleChange!.type, joined!.type, created!.type]).toEqual([
      'member.role_changed',
      'member.joined',
      'trip.created',
    ])
    expect(roleChange!.revertible).toBe(false)
    expect((await owner.agent.post(`${t}/history/${roleChange!.id}/revert`)).status).toBe(409)

    // Restoring to an empty sheet leaves people with accounts alone.
    expect(
      (await owner.agent.post(`${t}/history/restore`).send({ activityId: created!.id })).status,
    ).toBe(409)
    const member = (await load(owner, trip.id)).people.find((p) => p.id === memberId)
    expect(member!.role).toBe('editor')
  })

  it('records nothing when a save changes nothing', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(owner)
    const t = `/api/trips/${trip.id}`
    const g = ghostIds[0]!
    const body = validExpense(ownerId, [ownerId, g], {
      amount: 30,
      splitMode: 'exact',
      splits: { [ownerId]: 10, [g]: 20 },
    })
    const e = await owner.agent.post(`${t}/expenses`).send(body)
    const c = await owner.agent
      .post(`${t}/charges`)
      .send({ from: g, to: ownerId, description: 'Taxi', amount: 8 })
    const before = await history(owner, trip.id)

    // What the edit forms send on Save: every field, unchanged.
    expect((await owner.agent.patch(`${t}/expenses/${e.body.id}`).send(body)).status).toBe(200)
    expect(
      (
        await owner.agent
          .patch(`${t}/charges/${c.body.id}`)
          .send({ from: g, to: ownerId, description: 'Taxi', amount: 8 })
      ).status,
    ).toBe(200)
    expect((await owner.agent.patch(t).send({ name: trip.name, budget: null })).status).toBe(200)

    expect((await history(owner, trip.id)).map((i) => i.id)).toEqual(before.map((i) => i.id))

    // A real change still lands.
    await owner.agent.patch(`${t}/expenses/${e.body.id}`).send({ ...body, description: 'Cab' })
    expect((await history(owner, trip.id))[0]!.type).toBe('expense.updated')
  })

  it('names what an undo undid, and marks the original until the undo is undone', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    const t = `/api/trips/${trip.id}`
    const e = await owner.agent
      .post(`${t}/expenses`)
      .send(validExpense(ownerId, [ownerId], { description: 'Hotel' }))
    await owner.agent.delete(`${t}/expenses/${e.body.id}`)
    const [deleted] = await history(owner, trip.id)
    await owner.agent.post(`${t}/history/${deleted!.id}/revert`)

    const [undo, original] = await history(owner, trip.id)
    expect(undo).toMatchObject({
      type: 'history.reverted',
      of: { type: 'expense.deleted', actorName: 'Olive', description: 'Hotel' },
      superseded: null,
    })
    expect(original).toMatchObject({
      id: deleted!.id,
      revertible: false,
      superseded: { kind: 'undone', actorName: 'Olive', byActivityId: undo!.id },
    })

    // Undoing the undo puts the delete back in force, and the mark moves.
    await owner.agent.post(`${t}/history/${undo!.id}/revert`)
    const [redo, undoAgain, originalAgain] = await history(owner, trip.id)
    expect(redo).toMatchObject({
      redo: true,
      of: { type: 'expense.deleted', description: 'Hotel' },
    })

    // And undoing the redo is plainly an undo of the delete again.
    await owner.agent.post(`${t}/history/${redo!.id}/revert`)
    const [again] = await history(owner, trip.id)
    expect(again).toMatchObject({ of: { type: 'expense.deleted' } })
    expect(again!.redo).toBeUndefined()
    expect(undoAgain!.superseded).toMatchObject({ kind: 'undone', byActivityId: redo!.id })
    expect(originalAgain!.superseded).toBeNull()
    expect(originalAgain!.revertible).toBe(true)
  })

  it('marks what a restore rolled back, and clears it when the restore is undone', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    const t = `/api/trips/${trip.id}`
    for (const description of ['A', 'B', 'C']) {
      await owner.agent
        .post(`${t}/expenses`)
        .send(validExpense(ownerId, [ownerId], { description }))
    }
    const [, , addedA] = await history(owner, trip.id)
    await owner.agent.post(`${t}/history/restore`).send({ activityId: addedA!.id })

    const [restore, addedC, addedB, a] = await history(owner, trip.id)
    expect(restore).toMatchObject({
      of: { type: 'expense.added', description: 'A' },
      position: 'after',
      superseded: null,
    })
    expect(addedC!.superseded).toMatchObject({ kind: 'rolled_back', byActivityId: restore!.id })
    expect(addedB!.superseded).toMatchObject({ kind: 'rolled_back' })
    expect(a!.superseded).toBeNull()

    await owner.agent.post(`${t}/history/${restore!.id}/revert`)
    const after = await history(owner, trip.id)
    expect(after[0]!.of).toMatchObject({
      type: 'history.restored',
      position: 'after',
      of: { type: 'expense.added', description: 'A' },
    })
    expect(after.find((i) => i.id === addedC!.id)!.superseded).toBeNull()
    expect(after.find((i) => i.id === restore!.id)!.superseded).toMatchObject({ kind: 'undone' })
  })

  it('pages back with ?before=', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    for (let i = 0; i < 3; i++) {
      await owner.agent
        .post(`/api/trips/${trip.id}/expenses`)
        .send(validExpense(ownerId, [ownerId], { description: `E${i}` }))
    }
    const first = await owner.agent.get(`/api/trips/${trip.id}/history?limit=2`)
    expect(first.body.hasMore).toBe(true)
    const last = first.body.items[1].id as string
    const second = await owner.agent.get(`/api/trips/${trip.id}/history?limit=2&before=${last}`)
    expect(second.body.items.map((i: HistoryItem) => i.type)).toEqual([
      'expense.added',
      'trip.created',
    ])
    expect(second.body.hasMore).toBe(false)
    expect(second.body.memberNames[ownerId]).toBe('Olive')
  })
})

describe('revision history realtime', () => {
  let server: Server
  beforeAll(async () => {
    server = app.listen(0)
    await new Promise((resolve) => server.on('listening', resolve))
  })
  afterAll(() => {
    server.close()
  })

  it('pushes the restored sheet to other members', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    const { user: viewer } = await joinAs(owner, trip.id, 'viewer')
    const e = await owner.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId]))
    await owner.agent.delete(`/api/trips/${trip.id}/expenses/${e.body.id}`)
    const [deleted] = await history(owner, trip.id)

    const sse = await connectSse(server, viewer, 'viewer-tab')
    try {
      await owner.agent.post(`/api/trips/${trip.id}/history/${deleted!.id}/revert`)
      const event = await sse.next((ev) => ev.type === 'trip:snapshot')
      expect(event).toMatchObject({ tripId: trip.id })
      expect((event as { trip: TripJson }).trip.expenses).toHaveLength(1)
    } finally {
      sse.close()
    }
  })
})
