import { describe, expect, it } from 'vitest'
import type { ActivityItemJson } from '../src/activity.js'
import {
  createTrip,
  createTripWithGhosts,
  registerUser,
  validExpense,
  type TestUser,
} from './helpers.js'

async function feed(user: TestUser, query = ''): Promise<ActivityItemJson[]> {
  const res = await user.agent.get(`/api/activity${query}`)
  expect(res.status).toBe(200)
  return res.body.items as ActivityItemJson[]
}

describe('activity log', () => {
  it('records one entry per mutation with denormalized payloads', async () => {
    const user = await registerUser('Maya')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 2)

    const expense = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, ghostIds[0]!], { amount: 42 }))
    await user.agent
      .post(`/api/trips/${trip.id}/charges`)
      .send({ from: ghostIds[0], to: ownerId, description: 'Taxi IOU', amount: 8 })
    await user.agent.post(`/api/trips/${trip.id}/settlements`).send({
      from: ghostIds[0],
      to: ownerId,
      date: '2026-07-03',
      note: 'e-transfer',
      amount: 20,
    })

    const items = await feed(user)
    // Newest first, back to the trip's creation (member.* entries are not
    // written for creation-time ghosts).
    expect(items.map((i) => i.type)).toEqual([
      'settlement.added',
      'charge.added',
      'expense.added',
      'trip.created',
    ])
    expect(items[2]).toMatchObject({
      tripId: trip.id,
      tripName: trip.name,
      actorName: 'Maya',
      description: 'Group dinner',
      amount: 42,
    })
    expect(items[1]).toMatchObject({
      description: 'Taxi IOU',
      fromName: 'Ghost 1',
      targetName: 'Maya',
      amount: 8,
    })
    expect(items[0]).toMatchObject({
      description: 'e-transfer',
      fromName: 'Ghost 1',
      targetName: 'Maya',
      amount: 20,
    })

    // Update + delete keep rendering after the expense is gone.
    const expenseId = expense.body.id as string
    await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${expenseId}`)
      .send({ description: 'Fancy dinner' })
    await user.agent.delete(`/api/trips/${trip.id}/expenses/${expenseId}`)
    const after = await feed(user)
    expect(after[0]).toMatchObject({
      type: 'expense.deleted',
      description: 'Fancy dinner',
      amount: 42,
    })
    expect(after[1]).toMatchObject({
      type: 'expense.updated',
      description: 'Fancy dinner',
    })
  })

  it('collapses a bulk import into a single entry', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)

    const rows = Array.from({ length: 5 }, (_, i) =>
      validExpense(ownerId, [ownerId, ghostIds[0]!], {
        description: `Row ${i}`,
        amount: 10,
      }),
    )
    const res = await user.agent.post(`/api/trips/${trip.id}/expenses/bulk`).send(rows)
    expect(res.status).toBe(201)

    const items = await feed(user)
    expect(items.map((i) => i.type)).toEqual(['expenses.imported', 'trip.created'])
    expect(items[0]).toMatchObject({
      type: 'expenses.imported',
      count: 5,
      amount: 50,
    })
  })

  it('records member add/remove/join', async () => {
    const owner = await registerUser('Maya')
    const joiner = await registerUser('Leo')
    const trip = await createTrip(owner)

    const added = await owner.agent.post(`/api/trips/${trip.id}/members`).send({ name: 'Sam' })
    await owner.agent.delete(`/api/trips/${trip.id}/members/${added.body.id}`)
    const invite = await owner.agent.post(`/api/trips/${trip.id}/invites`).send({})
    await joiner.agent.post(`/api/invites/${invite.body.code}/accept`)

    const items = await feed(owner)
    expect(items.map((i) => i.type)).toEqual([
      'member.joined',
      'member.removed',
      'member.added',
      'trip.created',
    ])
    expect(items[0]!.actorName).toBe('Leo')
    expect(items[1]).toMatchObject({ actorName: 'Maya', targetName: 'Sam' })
    expect(items[2]).toMatchObject({ actorName: 'Maya', targetName: 'Sam' })
  })

  it('scopes the cross-trip feed to the caller and honors limit', async () => {
    const member = await registerUser()
    const outsider = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(member)

    for (let i = 0; i < 3; i++) {
      await member.agent
        .post(`/api/trips/${trip.id}/expenses`)
        .send(validExpense(ownerId, [ownerId, ghostIds[0]!], { description: `E${i}` }))
    }

    expect(await feed(outsider)).toEqual([])
    const limited = await feed(member, '?limit=2')
    expect(limited).toHaveLength(2)
    expect(limited[0]!.description).toBe('E2')
  })

  it('serves a per-trip feed to members only', async () => {
    const member = await registerUser()
    const outsider = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(member)
    await member.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, ghostIds[0]!]))

    const res = await member.agent.get(`/api/trips/${trip.id}/activity`)
    expect(res.status).toBe(200)
    expect(res.body.items.map((i: ActivityItemJson) => i.type)).toEqual([
      'expense.added',
      'trip.created',
    ])

    expect((await outsider.agent.get(`/api/trips/${trip.id}/activity`)).status).toBe(404)
  })
})
