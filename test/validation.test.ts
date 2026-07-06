import { describe, expect, it } from 'vitest'
import { createTripWithGhosts, registerUser, validExpense, type TestUser } from './helpers.js'

const FOREIGN_ID = '00000000-0000-4000-8000-000000000000'

async function expectExpense400(
  user: TestUser,
  tripId: string,
  body: Record<string, unknown>,
  field: string,
): Promise<void> {
  const res = await user.agent.post(`/api/trips/${tripId}/expenses`).send(body)
  expect(res.status, `expected 400 for field ${field}`).toBe(400)
  expect(res.body.fields?.[field], `expected error on field ${field}`).toBeDefined()
}

describe('validation rules', () => {
  it('rejects invalid expenses with field-level errors', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const ok = validExpense(ownerId, [ownerId, ghostIds[0]!])

    await expectExpense400(user, trip.id, { ...ok, description: '   ' }, 'description')
    await expectExpense400(user, trip.id, { ...ok, amount: 0 }, 'amount')
    await expectExpense400(user, trip.id, { ...ok, amount: -12.5 }, 'amount')
    await expectExpense400(user, trip.id, { ...ok, amount: 0.001 }, 'amount') // rounds to 0 cents
    await expectExpense400(user, trip.id, { ...ok, amount: 'abc' }, 'amount')
    await expectExpense400(user, trip.id, { ...ok, participants: [] }, 'participants')
    await expectExpense400(user, trip.id, { ...ok, paidBy: FOREIGN_ID }, 'paidBy')
    await expectExpense400(
      user,
      trip.id,
      { ...ok, participants: [FOREIGN_ID] },
      'participants.0',
    )
    await expectExpense400(user, trip.id, { ...ok, category: 'Souvenirs' }, 'category')
    await expectExpense400(user, trip.id, { ...ok, date: '06/12/2026' }, 'date')
    await expectExpense400(user, trip.id, { ...ok, date: '2026-13-40' }, 'date')

    // Nothing slipped through.
    const trips = await user.agent.get('/api/trips')
    expect(trips.body[0].expenses).toEqual([])
  })

  it('rejects a member of a DIFFERENT trip the user belongs to', async () => {
    const user = await registerUser()
    const { trip } = await createTripWithGhosts(user)
    const other = await createTripWithGhosts(user)
    // Valid member id, wrong trip → still a 400.
    await expectExpense400(
      user,
      trip.id,
      validExpense(other.ownerId, [other.ownerId]),
      'paidBy',
    )
  })

  it('rejects invalid charges', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)
    const post = (body: Record<string, unknown>) =>
      user.agent.post(`/api/trips/${trip.id}/charges`).send(body)

    const same = await post({ from: ownerId, to: ownerId, description: 'x', amount: 5 })
    expect(same.status).toBe(400)
    expect(same.body.fields.to).toBeDefined()

    const foreign = await post({ from: FOREIGN_ID, to: ownerId, description: 'x', amount: 5 })
    expect(foreign.status).toBe(400)
    expect(foreign.body.fields.from).toBeDefined()

    const zero = await post({ from: ownerId, to: ghostIds[0], description: 'x', amount: 0 })
    expect(zero.status).toBe(400)
    expect(zero.body.fields.amount).toBeDefined()

    const blank = await post({ from: ownerId, to: ghostIds[0], description: '', amount: 5 })
    expect(blank.status).toBe(400)
    expect(blank.body.fields.description).toBeDefined()
  })

  it('rejects invalid trip bodies', async () => {
    const user = await registerUser()

    const noName = await user.agent.post('/api/trips').send({ name: ' ' })
    expect(noName.status).toBe(400)
    expect(noName.body.fields.name).toBeDefined()

    const badCover = await user.agent
      .post('/api/trips')
      .send({ name: 'Trip', cover: 'bg-fake-gradient' })
    expect(badCover.status).toBe(400)
    expect(badCover.body.fields.cover).toBeDefined()

    const badCurrency = await user.agent
      .post('/api/trips')
      .send({ name: 'Trip', currencyCode: 'dollars' })
    expect(badCurrency.status).toBe(400)
    expect(badCurrency.body.fields.currencyCode).toBeDefined()

    const badDate = await user.agent
      .post('/api/trips')
      .send({ name: 'Trip', startDate: '2026-02-30' })
    expect(badDate.status).toBe(400)
    expect(badDate.body.fields.startDate).toBeDefined()

    const { trip } = await createTripWithGhosts(user)
    const emptyPatch = await user.agent.patch(`/api/trips/${trip.id}`).send({})
    expect(emptyPatch.status).toBe(400)

    const badStatus = await user.agent
      .patch(`/api/trips/${trip.id}`)
      .send({ status: 'archived' })
    expect(badStatus.status).toBe(400)
    expect(badStatus.body.fields.status).toBeDefined()
  })

  it('rejects malformed JSON bodies with a 400', async () => {
    const user = await registerUser()
    const res = await user.agent
      .post('/api/trips')
      .set('Content-Type', 'application/json')
      .send('{"name": ')
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'Invalid JSON body' })
  })
})
