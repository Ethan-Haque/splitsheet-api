import { describe, expect, it } from 'vitest'
import { createTripWithGhosts, joinAs, registerUser, validExpense } from './helpers.js'

describe('roles', () => {
  it('lets a viewer read and comment but not change anything', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(owner)
    const expense = await owner.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, ghostIds[0]!]))
    const { user: viewer } = await joinAs(owner, trip.id, 'viewer')
    const t = `/api/trips/${trip.id}`

    const denied = [
      () => viewer.agent.patch(t).send({ name: 'Hijacked' }),
      () => viewer.agent.delete(t),
      () => viewer.agent.post(`${t}/expenses`).send(validExpense(ownerId, [ownerId])),
      () => viewer.agent.post(`${t}/expenses/bulk`).send([validExpense(ownerId, [ownerId])]),
      () => viewer.agent.patch(`${t}/expenses/${expense.body.id}`).send({ amount: 1 }),
      () => viewer.agent.delete(`${t}/expenses/${expense.body.id}`),
      () =>
        viewer.agent
          .post(`${t}/charges`)
          .send({ from: ownerId, to: ghostIds[0], description: 'x', amount: 1 }),
      () =>
        viewer.agent
          .post(`${t}/settlements`)
          .send({ from: ownerId, to: ghostIds[0], date: '2026-07-02', amount: 1 }),
      () => viewer.agent.post(`${t}/receipts`),
      () => viewer.agent.post(`${t}/members`).send({ name: 'Eve' }),
      () => viewer.agent.delete(`${t}/members/${ghostIds[1]}`),
      () => viewer.agent.post(`${t}/invites`).send({}),
      () => viewer.agent.get(`${t}/invites`),
    ]
    for (const attempt of denied) {
      const res = await attempt()
      expect(res.status).toBe(403)
    }

    expect((await viewer.agent.get(t)).status).toBe(200)
    expect((await viewer.agent.get(`${t}/history`)).status).toBe(200)
    const comment = await viewer.agent
      .post(`${t}/expenses/${expense.body.id}/comments`)
      .send({ body: 'Was this the sushi place?' })
    expect(comment.status).toBe(201)

    // Nothing moved.
    const reloaded = await owner.agent.get(t)
    expect(reloaded.body.name).toBe(trip.name)
    expect(reloaded.body.expenses).toHaveLength(1)
  })

  it('lets an editor change money rows but not the sheet, its people or history', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(owner)
    const { user: editor } = await joinAs(owner, trip.id, 'editor')
    const friend = await registerUser('Fran')
    await editor.agent.post('/api/friends').send({ email: friend.email })
    const t = `/api/trips/${trip.id}`

    const expense = await editor.agent
      .post(`${t}/expenses`)
      .send(validExpense(ownerId, [ownerId, ghostIds[0]!]))
    expect(expense.status).toBe(201)
    expect(
      (await editor.agent.patch(`${t}/expenses/${expense.body.id}`).send({ amount: 12 })).status,
    ).toBe(200)
    expect(
      (
        await editor.agent
          .post(`${t}/charges`)
          .send({ from: ownerId, to: ghostIds[0], description: 'Taxi', amount: 5 })
      ).status,
    ).toBe(201)
    expect((await editor.agent.post(`${t}/members`).send({ name: 'Placeholder' })).status).toBe(201)

    const history = await owner.agent.get(`${t}/history`)
    const someEntry = history.body.items[0].id as string
    const denied = [
      () => editor.agent.patch(t).send({ name: 'Hijacked' }),
      () => editor.agent.delete(t),
      () => editor.agent.post(`${t}/invites`).send({}),
      () => editor.agent.delete(`${t}/members/${ghostIds[1]}`),
      () => editor.agent.patch(`${t}/members/${ghostIds[1]}`).send({ role: 'editor' }),
      () => editor.agent.post(`${t}/members`).send({ userId: friend.id }),
      () => editor.agent.post(`${t}/history/${someEntry}/revert`),
      () => editor.agent.post(`${t}/history/restore`).send({ activityId: someEntry }),
    ]
    for (const attempt of denied) {
      const res = await attempt()
      expect(res.status).toBe(403)
    }
  })

  it('lets the owner change roles, which takes effect immediately', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(owner)
    const { user: viewer, memberId } = await joinAs(owner, trip.id, 'viewer')
    const t = `/api/trips/${trip.id}`
    const add = () => viewer.agent.post(`${t}/expenses`).send(validExpense(ownerId, [ownerId]))

    expect((await add()).status).toBe(403)
    const promoted = await owner.agent.patch(`${t}/members/${memberId}`).send({ role: 'editor' })
    expect(promoted.status).toBe(200)
    expect(promoted.body.role).toBe('editor')
    expect((await add()).status).toBe(201)

    await owner.agent.patch(`${t}/members/${memberId}`).send({ role: 'viewer' })
    expect((await add()).status).toBe(403)

    // The owner's own role is fixed, placeholders have no access to grant,
    // and 'owner' can't be handed out.
    expect(
      (await owner.agent.patch(`${t}/members/${ownerId}`).send({ role: 'viewer' })).status,
    ).toBe(409)
    expect(
      (await owner.agent.patch(`${t}/members/${ghostIds[0]}`).send({ role: 'viewer' })).status,
    ).toBe(400)
    expect(
      (await owner.agent.patch(`${t}/members/${memberId}`).send({ role: 'owner' })).status,
    ).toBe(400)
  })

  it('gives claim links editor access by default', async () => {
    const owner = await registerUser('Olive')
    const { trip, ghostIds } = await createTripWithGhosts(owner)
    const invite = await owner.agent
      .post(`/api/trips/${trip.id}/invites`)
      .send({ claimMemberId: ghostIds[0] })
    expect(invite.body.role).toBe('editor')
    const bob = await registerUser('Bob')
    const joined = await bob.agent.post(`/api/invites/${invite.body.code}/accept`)
    const claimed = joined.body.people.find((p: { id: string }) => p.id === ghostIds[0])
    expect(claimed).toMatchObject({ userId: bob.id, role: 'editor' })
  })
})
