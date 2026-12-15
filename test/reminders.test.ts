import { describe, expect, it } from 'vitest'
import { sentMail } from '../src/mail/index.js'
import { createTripWithGhosts, joinAs, lastMailTo, registerUser, validExpense } from './helpers.js'

describe('pay info', () => {
  it('is set on /me, trimmed, and cleared by a blank', async () => {
    const user = await registerUser()
    expect((await user.agent.get('/api/auth/me')).body.payInfo).toBeNull()

    const set = await user.agent
      .patch('/api/auth/me')
      .send({ payInfo: '  e-Transfer: me@bank.ca  ' })
    expect(set.status).toBe(200)
    expect(set.body.payInfo).toBe('e-Transfer: me@bank.ca')
    expect((await user.agent.get('/api/auth/me')).body.payInfo).toBe('e-Transfer: me@bank.ca')

    expect((await user.agent.patch('/api/auth/me').send({ payInfo: '' })).body.payInfo).toBeNull()
    expect((await user.agent.patch('/api/auth/me').send({ payInfo: 'x'.repeat(201) })).status).toBe(400)
  })

  it('shows trip-mates’ pay info, and only to trip-mates', async () => {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    await owner.agent.patch('/api/auth/me').send({ payInfo: 'olive@bank.ca' })
    const { user: viewer } = await joinAs(owner, trip.id, 'viewer')

    const info = await viewer.agent.get(`/api/trips/${trip.id}/settle-info`)
    expect(info.status).toBe(200)
    expect(info.body.payInfo).toEqual({ [ownerId]: 'olive@bank.ca' })

    const stranger = await registerUser()
    expect((await stranger.agent.get(`/api/trips/${trip.id}/settle-info`)).status).toBe(404)
  })
})

describe('payment reminders', () => {
  /** Olive paid 90 split with Vera, so Vera owes Olive 45. */
  async function owedTrip() {
    const owner = await registerUser('Olive')
    const { trip, ownerId } = await createTripWithGhosts(owner)
    await owner.agent.patch('/api/auth/me').send({ payInfo: 'olive@bank.ca' })
    const { user: debtor, memberId: debtorId } = await joinAs(owner, trip.id, 'viewer')
    const exp = await owner.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, debtorId], { amount: 90 }))
    expect(exp.status).toBe(201)
    return { owner, ownerId, debtor, debtorId, trip }
  }

  it('emails the debtor with the amount and the creditor’s pay info, once a day', async () => {
    const { owner, debtor, debtorId, trip } = await owedTrip()
    const url = `/api/trips/${trip.id}/reminders`

    const res = await owner.agent.post(url).send({ toMemberId: debtorId, amount: 45 })
    expect(res.status).toBe(201)
    const mail = lastMailTo(debtor.email)
    expect(mail.subject).toContain('$45.00')
    expect(mail.plain).toContain('olive@bank.ca')

    const info = await owner.agent.get(`/api/trips/${trip.id}/settle-info`)
    expect(info.body.reminded[debtorId]).toBe(res.body.remindedAt)

    const before = sentMail.length
    const again = await owner.agent.post(url).send({ toMemberId: debtorId, amount: 45 })
    expect(again.status).toBe(429)
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0)
    expect(sentMail.length).toBe(before)
  })

  it('refuses when nothing is owed, for ghosts, and for yourself', async () => {
    const { owner, ownerId, debtor, trip } = await owedTrip()
    const url = `/api/trips/${trip.id}/reminders`

    // The debtor is owed nothing, so can't remind the creditor.
    const backwards = await debtor.agent.post(url).send({ toMemberId: ownerId, amount: 45 })
    expect(backwards.status).toBe(409)

    const self = await owner.agent.post(url).send({ toMemberId: ownerId, amount: 1 })
    expect(self.status).toBe(400)

    // A ghost member has no account to email.
    const ghostTrip = await createTripWithGhosts(owner, 1)
    const ghost = await owner.agent
      .post(`/api/trips/${ghostTrip.trip.id}/reminders`)
      .send({ toMemberId: ghostTrip.ghostIds[0], amount: 1 })
    expect(ghost.status).toBe(409)
    expect(ghost.body.code ?? ghost.body.error?.code ?? JSON.stringify(ghost.body)).toMatch(/no_account/)
  })
})
