import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { BALANCE_EPSILON, computeBalances, round2, shareOf } from '../src/balances.js'
import { receiptsDir } from '../src/storage.js'
import { createTripWithGhosts, registerUser, validExpense } from './helpers.js'
import type { TripJson } from '../src/serialize.js'

/** Absolute path of a stored receipt, from the URL the upload route returned. */
function receiptFile(url: string): string {
  return path.join(receiptsDir, path.basename(url))
}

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
      splitMode: 'equal',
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
    const res = await user.agent
      .post(`/api/trips/${trip.id}/expenses/bulk`)
      .send([good(), { ...good(), paidBy: '00000000-0000-4000-8000-000000000000' }, good()])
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

  it('creates a weighted (shares) split whose cents sum exactly', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 2)
    const participants = [ownerId, ...ghostIds]

    const res = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, participants, {
        amount: 100,
        splitMode: 'shares',
        splits: { [ownerId]: 1, [ghostIds[0]!]: 1, [ghostIds[1]!]: 2 },
      }),
    )
    expect(res.status).toBe(201)
    expect(res.body.splitMode).toBe('shares')
    expect(res.body.splits).toEqual({
      [ownerId]: 1,
      [ghostIds[0]!]: 1,
      [ghostIds[1]!]: 2,
    })

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    const expense = reloaded!.expenses[0]!
    const shares = participants.map((id) => shareOf(expense, id))
    // 100.00 at 1:1:2 → 25.00 + 25.00 + 50.00; always sums to the total.
    expect(shares.reduce((s, v) => s + v, 0)).toBeCloseTo(100, 10)
    expect(shareOf(expense, ghostIds[1]!)).toBe(50)

    const balances = computeBalances(reloaded!)
    const net = Object.values(balances).reduce((s, v) => s + v, 0)
    expect(Math.abs(net)).toBeLessThan(BALANCE_EPSILON)
  })

  it('distributes indivisible cents deterministically in shares mode', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 2)
    const participants = [ownerId, ...ghostIds]

    const res = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, participants, {
        amount: 100,
        splitMode: 'shares',
        splits: { [ownerId]: 1, [ghostIds[0]!]: 1, [ghostIds[1]!]: 1 },
      }),
    )
    expect(res.status).toBe(201)

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    const expense = reloaded!.expenses[0]!
    const cents = participants
      .map((id) => Math.round(shareOf(expense, id) * 100))
      .sort((a, b) => a - b)
    expect(cents).toEqual([3333, 3333, 3334])
  })

  it('creates an exact split and rejects sums that miss the total', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 1)
    const participants = [ownerId, ghostIds[0]!]

    const bad = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, participants, {
        amount: 90,
        splitMode: 'exact',
        splits: { [ownerId]: 30, [ghostIds[0]!]: 50 },
      }),
    )
    expect(bad.status).toBe(400)
    expect(bad.body.fields.splits).toBeDefined()

    const res = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, participants, {
        amount: 90,
        splitMode: 'exact',
        splits: { [ownerId]: 30.25, [ghostIds[0]!]: 59.75 },
      }),
    )
    expect(res.status).toBe(201)
    expect(res.body.splits).toEqual({ [ownerId]: 30.25, [ghostIds[0]!]: 59.75 })

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(shareOf(reloaded!.expenses[0]!, ghostIds[0]!)).toBe(59.75)
  })

  it('rejects malformed splits', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 1)
    const participants = [ownerId, ghostIds[0]!]

    // Shares mode with a missing / fractional / zero weight.
    for (const splits of [
      { [ownerId]: 1 },
      { [ownerId]: 1.5, [ghostIds[0]!]: 1 },
      { [ownerId]: 0, [ghostIds[0]!]: 1 },
    ]) {
      const res = await user.agent
        .post(`/api/trips/${trip.id}/expenses`)
        .send(validExpense(ownerId, participants, { splitMode: 'shares', splits }))
      expect(res.status).toBe(400)
    }

    // Splits naming a non-participant.
    const stranger = await user.agent.post(`/api/trips/${trip.id}/expenses`).send(
      validExpense(ownerId, [ownerId], {
        splitMode: 'shares',
        splits: { [ownerId]: 1, [ghostIds[0]!]: 1 },
      }),
    )
    expect(stranger.status).toBe(400)

    // Equal mode with stray per-person values.
    const stray = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, participants, { splits: { [ownerId]: 1 } }))
    expect(stray.status).toBe(400)
  })

  it('patches an expense between split modes', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user, 1)
    const participants = [ownerId, ghostIds[0]!]
    const created = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, participants, { amount: 90 }))

    // equal → exact
    const toExact = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ splitMode: 'exact', splits: { [ownerId]: 60, [ghostIds[0]!]: 30 } })
    expect(toExact.status).toBe(200)
    expect(toExact.body.splitMode).toBe('exact')
    expect(toExact.body.splits).toEqual({ [ownerId]: 60, [ghostIds[0]!]: 30 })

    // Changing the amount of an exact split without new splits fails the sum check.
    const badAmount = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ amount: 100 })
    expect(badAmount.status).toBe(400)

    // exact → equal drops the per-person values.
    const backToEqual = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ splitMode: 'equal' })
    expect(backToEqual.status).toBe(200)
    expect(backToEqual.body.splitMode).toBe('equal')
    expect(backToEqual.body.splits).toBeUndefined()
  })

  it('deletes an expense', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)
    const created = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId]))

    const del = await user.agent.delete(`/api/trips/${trip.id}/expenses/${created.body.id}`)
    expect(del.status).toBe(204)
    const again = await user.agent.delete(`/api/trips/${trip.id}/expenses/${created.body.id}`)
    expect(again.status).toBe(404)
    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(reloaded!.expenses).toEqual([])
  })

  // 1×1 transparent PNG, enough for multer to accept the mimetype.
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  )

  it('uploads a receipt and attaches it to an expense', async () => {
    const user = await registerUser()
    const { trip, ownerId, ghostIds } = await createTripWithGhosts(user)

    const up = await user.agent
      .post(`/api/trips/${trip.id}/receipts`)
      .attach('file', TINY_PNG, { filename: 'receipt.png', contentType: 'image/png' })
    expect(up.status).toBe(201)
    expect(up.body.url).toMatch(/^\/uploads\/receipts\/[\w.-]+\.png$/)

    const created = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId, ghostIds[0]!], { receiptUrl: up.body.url }))
    expect(created.status).toBe(201)
    expect(created.body.receiptUrl).toBe(up.body.url)

    const [reloaded] = (await user.agent.get('/api/trips')).body as TripJson[]
    expect(reloaded!.expenses[0]!.receiptUrl).toBe(up.body.url)

    // The file is reachable at the returned path.
    const img = await user.agent.get(up.body.url)
    expect(img.status).toBe(200)

    // Null clears it, and the field drops out of the payload.
    const cleared = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ receiptUrl: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body.receiptUrl).toBeUndefined()
  })

  /** Uploads the tiny PNG and returns both its URL and its path on disk. */
  async function uploadReceipt(
    user: Awaited<ReturnType<typeof registerUser>>,
    tripId: string,
  ): Promise<{ url: string; file: string }> {
    const up = await user.agent
      .post(`/api/trips/${tripId}/receipts`)
      .attach('file', TINY_PNG, { filename: 'receipt.png', contentType: 'image/png' })
    expect(up.status).toBe(201)
    expect(existsSync(receiptFile(up.body.url))).toBe(true)
    return { url: up.body.url, file: receiptFile(up.body.url) }
  }

  it('deletes the stored file when the expense is deleted', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)
    const receipt = await uploadReceipt(user, trip.id)

    const created = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId], { receiptUrl: receipt.url }))
    expect(created.status).toBe(201)

    const removed = await user.agent.delete(`/api/trips/${trip.id}/expenses/${created.body.id}`)
    expect(removed.status).toBe(204)
    expect(existsSync(receipt.file)).toBe(false)
  })

  it('deletes the previous file when a receipt is replaced or cleared', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)
    const first = await uploadReceipt(user, trip.id)

    const created = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId], { receiptUrl: first.url }))
    expect(created.status).toBe(201)

    // Swapping in a new image drops the old file and keeps the new one.
    const second = await uploadReceipt(user, trip.id)
    const replaced = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ receiptUrl: second.url })
    expect(replaced.status).toBe(200)
    expect(existsSync(first.file)).toBe(false)
    expect(existsSync(second.file)).toBe(true)

    // A patch that does not mention receiptUrl must leave the file alone.
    const untouched = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ description: 'Renamed' })
    expect(untouched.status).toBe(200)
    expect(existsSync(second.file)).toBe(true)

    // Clearing it removes the file too.
    const cleared = await user.agent
      .patch(`/api/trips/${trip.id}/expenses/${created.body.id}`)
      .send({ receiptUrl: null })
    expect(cleared.status).toBe(200)
    expect(existsSync(second.file)).toBe(false)
  })

  it('deletes every receipt in the trip when the trip is deleted', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)
    const one = await uploadReceipt(user, trip.id)
    const two = await uploadReceipt(user, trip.id)

    for (const receipt of [one, two]) {
      const created = await user.agent
        .post(`/api/trips/${trip.id}/expenses`)
        .send(validExpense(ownerId, [ownerId], { receiptUrl: receipt.url }))
      expect(created.status).toBe(201)
    }

    const removed = await user.agent.delete(`/api/trips/${trip.id}`)
    expect(removed.status).toBe(204)
    expect(existsSync(one.file)).toBe(false)
    expect(existsSync(two.file)).toBe(false)
  })

  it('rejects a non-image upload and an arbitrary receipt path', async () => {
    const user = await registerUser()
    const { trip, ownerId } = await createTripWithGhosts(user)

    const badType = await user.agent
      .post(`/api/trips/${trip.id}/receipts`)
      .attach('file', Buffer.from('not an image'), {
        filename: 'x.txt',
        contentType: 'text/plain',
      })
    expect(badType.status).toBe(400)

    const badPath = await user.agent
      .post(`/api/trips/${trip.id}/expenses`)
      .send(validExpense(ownerId, [ownerId], { receiptUrl: 'https://evil.example/x.png' }))
    expect(badPath.status).toBe(400)
    expect(badPath.body.fields.receiptUrl).toBeDefined()
  })
})
