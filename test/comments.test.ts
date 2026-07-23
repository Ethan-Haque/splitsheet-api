import { describe, expect, it } from 'vitest'
import {
  createTrip,
  createTripWithGhosts,
  makeFriends,
  registerUser,
  validExpense,
} from './helpers.js'
import type { CommentJson, TripJson } from '../src/serialize.js'

/** Owner A plus member B (a befriended account), sharing one expense. */
async function tripWithTwoMembers() {
  const owner = await registerUser('Owner')
  const member = await registerUser('Member')
  await makeFriends(owner, member)
  const trip = (await createTrip(owner, { memberUserIds: [member.id] })) as TripJson
  const ownerMember = trip.people.find((p) => p.userId === owner.id)!
  const memberRow = trip.people.find((p) => p.userId === member.id)!
  const expense = await owner.agent
    .post(`/api/trips/${trip.id}/expenses`)
    .send(validExpense(ownerMember.id, [ownerMember.id, memberRow.id]))
  return { owner, member, trip, ownerMember, memberRow, expenseId: expense.body.id as string }
}

describe('expense comments', () => {
  it('posts a comment, denormalizing the author, and lists it', async () => {
    const { owner, trip, ownerMember, expenseId } = await tripWithTwoMembers()

    const res = await owner.agent
      .post(`/api/trips/${trip.id}/expenses/${expenseId}/comments`)
      .send({ body: '  Was this the taxi or the hotel?  ' })
    expect(res.status).toBe(201)
    expect(res.body).toEqual({
      id: expect.any(String),
      expenseId,
      authorMemberId: ownerMember.id,
      authorUserId: owner.id,
      authorName: 'Owner',
      authorColor: ownerMember.color,
      body: 'Was this the taxi or the hotel?', // trimmed
      createdAt: expect.any(String),
    })

    const list = await owner.agent.get(`/api/trips/${trip.id}/expenses/${expenseId}/comments`)
    expect(list.status).toBe(200)
    expect((list.body as CommentJson[]).map((c) => c.id)).toEqual([res.body.id])
  })

  it('reports per-expense counts for the trip', async () => {
    const { owner, member, trip, expenseId } = await tripWithTwoMembers()
    await owner.agent
      .post(`/api/trips/${trip.id}/expenses/${expenseId}/comments`)
      .send({ body: 'first' })
    await member.agent
      .post(`/api/trips/${trip.id}/expenses/${expenseId}/comments`)
      .send({ body: 'second' })

    const res = await owner.agent.get(`/api/trips/${trip.id}/comments/counts`)
    expect(res.status).toBe(200)
    expect(res.body.counts).toEqual({ [expenseId]: 2 })
  })

  it('rejects an empty comment', async () => {
    const { owner, trip, expenseId } = await tripWithTwoMembers()
    const res = await owner.agent
      .post(`/api/trips/${trip.id}/expenses/${expenseId}/comments`)
      .send({ body: '   ' })
    expect(res.status).toBe(400)
    expect(res.body.fields.body).toBeDefined()
  })

  it('404s for an expense that is not in the trip', async () => {
    const { owner, trip } = await tripWithTwoMembers()
    const stranger = await registerUser('Stranger')
    const otherTrip = await createTripWithGhosts(stranger)
    const otherExpense = await stranger.agent
      .post(`/api/trips/${otherTrip.trip.id}/expenses`)
      .send(validExpense(otherTrip.ownerId, [otherTrip.ownerId]))

    const res = await owner.agent
      .post(`/api/trips/${trip.id}/expenses/${otherExpense.body.id}/comments`)
      .send({ body: 'sneaking in' })
    expect(res.status).toBe(404)
  })

  it('lets the author delete their own comment but not a stranger', async () => {
    const { owner, member, trip, expenseId } = await tripWithTwoMembers()
    const ownerComment = await owner.agent
      .post(`/api/trips/${trip.id}/expenses/${expenseId}/comments`)
      .send({ body: "owner's note" })

    // A different member cannot delete the owner's comment.
    const forbidden = await member.agent.delete(
      `/api/trips/${trip.id}/comments/${ownerComment.body.id}`,
    )
    expect(forbidden.status).toBe(403)

    const own = await owner.agent.delete(`/api/trips/${trip.id}/comments/${ownerComment.body.id}`)
    expect(own.status).toBe(204)
    const gone = await owner.agent.delete(`/api/trips/${trip.id}/comments/${ownerComment.body.id}`)
    expect(gone.status).toBe(404)
  })

  it('lets the trip owner delete another member comment', async () => {
    const { owner, member, trip, expenseId } = await tripWithTwoMembers()
    const memberComment = await member.agent
      .post(`/api/trips/${trip.id}/expenses/${expenseId}/comments`)
      .send({ body: "member's note" })

    const removed = await owner.agent.delete(
      `/api/trips/${trip.id}/comments/${memberComment.body.id}`,
    )
    expect(removed.status).toBe(204)
  })

  it('cascades comments when the expense is deleted', async () => {
    const { owner, trip, expenseId } = await tripWithTwoMembers()
    await owner.agent
      .post(`/api/trips/${trip.id}/expenses/${expenseId}/comments`)
      .send({ body: 'goodbye soon' })
    await owner.agent.delete(`/api/trips/${trip.id}/expenses/${expenseId}`)

    const counts = await owner.agent.get(`/api/trips/${trip.id}/comments/counts`)
    expect(counts.body.counts).toEqual({})
  })
})
