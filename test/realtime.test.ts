import type { Server } from 'node:http'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { app, createTrip, registerUser, validExpense, type TestUser } from './helpers.js'
import { baseUrl, connectSse, type SseClient } from './sse-helper.js'

let server: Server
const clients: SseClient[] = []

beforeAll(async () => {
  server = app.listen(0)
  await new Promise((resolve) => server.on('listening', resolve))
})

afterAll(() => {
  server.close()
})

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close()
})

async function connect(user: TestUser, clientId: string): Promise<SseClient> {
  const client = await connectSse(server, user, clientId)
  clients.push(client)
  return client
}

/** Owner + one joined member, via a real invite. */
async function tripWithTwoUsers() {
  const alice = await registerUser('Alice')
  const trip = await createTrip(alice)
  const invite = await alice.agent.post(`/api/trips/${trip.id}/invites`).send({})
  const bob = await registerUser('Bob')
  const joined = await bob.agent.post(`/api/invites/${invite.body.code}/accept`)
  expect(joined.status).toBe(200)
  return { alice, bob, trip: joined.body as typeof trip }
}

describe('GET /api/events', () => {
  it('rejects unauthenticated connections with plain JSON', async () => {
    const res = await fetch(`${baseUrl(server)}/api/events`)
    expect(res.status).toBe(401)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({ error: 'Authentication required' })
  })

  it('delivers expense mutations to other members with origin tagging', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const aliceMember = trip.people.find((p) => p.name === 'Alice')!
    const bobSse = await connect(bob, 'bob-tab-1')

    const created = await alice.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .set('X-Client-Id', 'alice-tab-1')
      .send(validExpense(aliceMember.id, [aliceMember.id]))
    expect(created.status).toBe(201)

    const upsert = await bobSse.next((e) => e.type === 'expense:upsert')
    expect(upsert).toEqual({
      type: 'expense:upsert',
      tripId: trip.id,
      origin: 'alice-tab-1',
      expenses: [created.body],
    })

    // The origin client receives its own event too (suppression is client-side).
    const aliceSse = await connect(alice, 'alice-tab-1')
    const patched = await alice.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .set('X-Client-Id', 'alice-tab-1')
      .send({ description: 'Renamed dinner' })
    expect(patched.status).toBe(200)
    const echo = await aliceSse.next((e) => e.type === 'expense:upsert')
    expect(echo).toMatchObject({ origin: 'alice-tab-1', expenses: [patched.body] })
    await bobSse.next(
      (e) => e.type === 'expense:upsert' && e.expenses[0]!.description === 'Renamed dinner',
    )

    const deleted = await alice.agent
      .delete(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .set('X-Client-Id', 'alice-tab-1')
    expect(deleted.status).toBe(204)
    const removal = await bobSse.next((e) => e.type === 'expense:delete')
    expect(removal).toEqual({
      type: 'expense:delete',
      tripId: trip.id,
      origin: 'alice-tab-1',
      expenseId: created.body.id,
    })
  })

  it('delivers charge and settlement events', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const [a, b] = [
      trip.people.find((p) => p.name === 'Alice')!,
      trip.people.find((p) => p.name === 'Bob')!,
    ]
    const bobSse = await connect(bob, 'bob-tab-1')

    const charge = await alice.agent
      .post(`/api/trips/${trip.id}/charges`)
      .send({ from: b.id, to: a.id, description: 'Cab', amount: 12.5 })
    expect(charge.status).toBe(201)
    expect(await bobSse.next((e) => e.type === 'charge:upsert')).toMatchObject({
      tripId: trip.id,
      origin: null, // no X-Client-Id sent
      charge: charge.body,
    })

    const settlement = await alice.agent
      .post(`/api/trips/${trip.id}/settlements`)
      .send({ from: b.id, to: a.id, date: '2026-07-03', amount: 10 })
    expect(settlement.status).toBe(201)
    expect(await bobSse.next((e) => e.type === 'settlement:upsert')).toMatchObject({
      settlement: settlement.body,
    })

    // Edits broadcast the same upsert as creation, so a client that missed the
    // REST response converges without polling.
    const editedCharge = await alice.agent
      .patch(`/api/trips/${trip.id}/charges/${charge.body.id}`)
      .send({ description: 'Airport cab', amount: 18 })
    expect(editedCharge.status).toBe(200)
    expect(
      await bobSse.next(
        (e) => e.type === 'charge:upsert' && e.charge.description === 'Airport cab',
      ),
    ).toMatchObject({ charge: editedCharge.body })

    const editedSettlement = await alice.agent
      .patch(`/api/trips/${trip.id}/settlements/${settlement.body.id}`)
      .send({ amount: 7.25 })
    expect(editedSettlement.status).toBe(200)
    expect(
      await bobSse.next((e) => e.type === 'settlement:upsert' && e.settlement.amount === 7.25),
    ).toMatchObject({ settlement: editedSettlement.body })
  })

  it('broadcasts a trip snapshot on trip PATCH and invite accept', async () => {
    const alice = await registerUser('Alice')
    const trip = await createTrip(alice)
    const aliceSse = await connect(alice, 'alice-tab-1')

    await alice.agent
      .patch(`/api/trips/${trip.id}`)
      .set('X-Client-Id', 'alice-other-tab')
      .send({ name: 'Renamed Trip' })
    const snapshot = await aliceSse.next((e) => e.type === 'trip:snapshot')
    expect(snapshot).toMatchObject({
      tripId: trip.id,
      origin: 'alice-other-tab',
      trip: { name: 'Renamed Trip' },
    })

    const invite = await alice.agent.post(`/api/trips/${trip.id}/invites`).send({})
    const bob = await registerUser('Bob')
    await bob.agent.post(`/api/invites/${invite.body.code}/accept`)
    const joinSnapshot = await aliceSse.next((e) => e.type === 'trip:snapshot')
    if (joinSnapshot.type !== 'trip:snapshot') throw new Error('unreachable')
    expect(joinSnapshot.trip.people.map((p) => p.name)).toContain('Bob')
  })

  it('roundtrips presence with editing drafts', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const aliceSse = await connect(alice, 'alice-tab-1')

    const report = await bob.agent.post(`/api/trips/${trip.id}/presence`).send({
      clientId: 'bob-tab-1',
      viewing: true,
      editing: {
        expenseId: 'new',
        field: 'description',
        drafts: { description: 'Kayak renta' },
      },
    })
    expect(report.status).toBe(204)

    const presence = await aliceSse.next((e) => e.type === 'presence')
    expect(presence).toEqual({
      type: 'presence',
      tripId: trip.id,
      viewers: [
        {
          clientId: 'bob-tab-1',
          userId: bob.id,
          name: 'Bob',
          editing: {
            expenseId: 'new',
            field: 'description',
            drafts: { description: 'Kayak renta' },
          },
        },
      ],
    })

    await bob.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-tab-1', viewing: false, editing: null })
    const gone = await aliceSse.next((e) => e.type === 'presence')
    expect(gone).toMatchObject({ viewers: [] })
  })

  it('clears presence when the SSE connection closes', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const aliceSse = await connect(alice, 'alice-tab-1')
    const bobSse = await connect(bob, 'bob-tab-1')

    await bob.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-tab-1', viewing: true, editing: null })
    await aliceSse.next((e) => e.type === 'presence' && e.viewers.length === 1)

    bobSse.close()
    const cleared = await aliceSse.next((e) => e.type === 'presence')
    expect(cleared).toMatchObject({ viewers: [] })
  })

  it("refuses a presence report naming another member's client id", async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const aliceSse = await connect(alice, 'alice-hijack')
    await connect(bob, 'bob-hijack')

    await bob.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-hijack', viewing: true, editing: null })
    await aliceSse.next((e) => e.type === 'presence' && e.viewers.length === 1)

    // Alice knows 'bob-hijack' because viewer lists carry every clientId, but
    // knowing it must not let her evict Bob or take over his entry.
    const evict = await alice.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-hijack', viewing: false, editing: null })
    expect(evict.status).toBe(403)

    const takeover = await alice.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-hijack', viewing: true, editing: null })
    expect(takeover.status).toBe(403)

    // Bob is still there, still Bob.
    const stillViewing = await alice.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'alice-hijack', viewing: true, editing: null })
    expect(stillViewing.status).toBe(204)
    const viewers = await aliceSse.next((e) => e.type === 'presence' && e.viewers.length === 2)
    expect(viewers).toMatchObject({
      viewers: expect.arrayContaining([
        expect.objectContaining({ clientId: 'bob-hijack', userId: bob.id, name: 'Bob' }),
      ]),
    })
  })

  it('sends the current viewers to a newly connected client', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    // Client ids are unique per test: clearClientPresence spans every trip, so
    // a close landing after the test ends would otherwise reach into the next.
    await bob.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-snapshot', viewing: true, editing: null })

    // Alice connects after the fact and must learn about Bob without waiting
    // for another mutation.
    const aliceSse = await connect(alice, 'alice-snapshot')
    const presence = await aliceSse.next((e) => e.type === 'presence')
    expect(presence).toMatchObject({
      tripId: trip.id,
      viewers: [{ clientId: 'bob-snapshot', userId: bob.id, name: 'Bob' }],
    })
  })

  it('keeps presence when a reconnecting client closes its stale connection', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const aliceSse = await connect(alice, 'alice-reconnect')
    const staleSse = await connect(bob, 'bob-reconnect')

    await bob.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-reconnect', viewing: true, editing: null })
    await aliceSse.next((e) => e.type === 'presence' && e.viewers.length === 1)

    // Bob reconnects under the same clientId, then the old socket's close
    // lands: the dead connection must not evict the live one's presence.
    await connect(bob, 'bob-reconnect')
    staleSse.close()
    await aliceSse.expectNone()

    // Still present, as a fresh connection's snapshot confirms.
    const laterSse = await connect(alice, 'alice-reconnect-2')
    expect(await laterSse.next((e) => e.type === 'presence')).toMatchObject({
      viewers: [{ clientId: 'bob-reconnect' }],
    })
  })

  it('clears presence when the newest connection closes, even if an older one lingers', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const aliceSse = await connect(alice, 'alice-leak')
    // A closed EventSource does not always tear its request down server-side,
    // so a tab can leave a connection behind that never fires 'close'. Cleanup
    // must not wait on it.
    await connect(bob, 'bob-leak')
    const newest = await connect(bob, 'bob-leak')

    await bob.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-leak', viewing: true, editing: null })
    await aliceSse.next((e) => e.type === 'presence' && e.viewers.length === 1)

    newest.close()
    expect(await aliceSse.next((e) => e.type === 'presence')).toMatchObject({ viewers: [] })
  })

  it('notifies and evicts a removed member', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const bobMember = trip.people.find((p) => p.name === 'Bob')!
    const aliceSse = await connect(alice, 'alice-tab-1')
    const bobSse = await connect(bob, 'bob-tab-1')

    await bob.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-tab-1', viewing: true, editing: null })
    await aliceSse.next((e) => e.type === 'presence' && e.viewers.length === 1)

    const removed = await alice.agent.delete(`/api/trips/${trip.id}/members/${bobMember.id}`)
    expect(removed.status).toBe(204)

    // Bob learns he was removed even though the membership row is gone.
    expect(await bobSse.next((e) => e.type === 'member:delete')).toMatchObject({
      tripId: trip.id,
      memberId: bobMember.id,
      userId: bob.id,
    })
    // Alice sees the removal and Bob's presence disappear.
    await aliceSse.next((e) => e.type === 'member:delete')
    await aliceSse.next((e) => e.type === 'presence' && e.viewers.length === 0)

    // Bob is out of the fan-out: Alice's next mutation never reaches him,
    // and his presence reports now 404 like any non-member request.
    const aliceMember = trip.people.find((p) => p.name === 'Alice')!
    await alice.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(aliceMember.id, [aliceMember.id]))
    await bobSse.expectNone()
    const denied = await bob.agent
      .post(`/api/trips/${trip.id}/presence`)
      .send({ clientId: 'bob-tab-1', viewing: true, editing: null })
    expect(denied.status).toBe(404)
    expect(denied.body).toEqual({ error: 'Not found' })
  })

  it('notifies members when the trip is deleted', async () => {
    const { alice, bob, trip } = await tripWithTwoUsers()
    const bobSse = await connect(bob, 'bob-tab-1')

    const deleted = await alice.agent
      .delete(`/api/trips/${trip.id}`)
      .set('X-Client-Id', 'alice-tab-1')
    expect(deleted.status).toBe(204)
    expect(await bobSse.next((e) => e.type === 'trip:delete')).toEqual({
      type: 'trip:delete',
      tripId: trip.id,
      origin: 'alice-tab-1',
    })
  })

  it('sends a targeted snapshot when a friend is added as a member', async () => {
    const alice = await registerUser('Alice')
    const bob = await registerUser('Bob')
    await alice.agent.post('/api/friends').send({ email: bob.email })
    const trip = await createTrip(alice)
    const bobSse = await connect(bob, 'bob-tab-1')

    const added = await alice.agent.post(`/api/trips/${trip.id}/members`).send({ userId: bob.id })
    expect(added.status).toBe(201)

    const snapshot = await bobSse.next((e) => e.type === 'trip:snapshot')
    if (snapshot.type !== 'trip:snapshot') throw new Error('unreachable')
    expect(snapshot.tripId).toBe(trip.id)
    expect(snapshot.trip.people.map((p) => p.name)).toContain('Bob')
  })
})
