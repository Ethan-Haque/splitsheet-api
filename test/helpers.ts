import request, { type Agent } from 'supertest'
import { expect } from 'vitest'
import { buildApp } from '../src/app.js'
import type { TripJson } from '../src/serialize.js'

export const app = buildApp()

let userSeq = 0

export type TestUser = {
  agent: Agent
  id: string
  email: string
  displayName: string
}

/** Registers a fresh user and returns a cookie-persisting supertest agent. */
export async function registerUser(displayName = 'Test User'): Promise<TestUser> {
  const agent = request.agent(app)
  const email = `user${++userSeq}-${Date.now()}@example.com`
  const res = await agent
    .post('/api/auth/register')
    .send({ email, password: 'password-123', displayName })
  expect(res.status).toBe(201)
  return { agent, id: res.body.id, email, displayName }
}

export async function createTrip(
  user: TestUser,
  body: Record<string, unknown> = {},
): Promise<TripJson> {
  const res = await user.agent
    .post('/api/trips')
    .send({ name: 'Test Trip', startDate: '2026-07-01', endDate: '2026-07-05', ...body })
  expect(res.status).toBe(201)
  return res.body as TripJson
}

/** Creates a trip with `ghostCount` ghost members and returns their ids too. */
export async function createTripWithGhosts(
  user: TestUser,
  ghostCount = 2,
): Promise<{ trip: TripJson; ownerId: string; ghostIds: string[] }> {
  const trip = await createTrip(user, {
    ghostMembers: Array.from({ length: ghostCount }, (_, i) => ({ name: `Ghost ${i + 1}` })),
  })
  const owner = trip.people.find((p) => p.name === user.displayName)!
  const ghostIds = trip.people.filter((p) => p.id !== owner.id).map((p) => p.id)
  return { trip, ownerId: owner.id, ghostIds }
}

/** Befriends `a` and `b` (mutual and immediate) via the API. */
export async function makeFriends(a: TestUser, b: TestUser): Promise<void> {
  const res = await a.agent.post('/api/friends').send({ email: b.email })
  expect(res.status).toBe(201)
}

export function validExpense(
  paidBy: string,
  participants: string[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    date: '2026-07-02',
    description: 'Group dinner',
    category: 'Food',
    paidBy,
    amount: 90,
    participants,
    ...overrides,
  }
}

/** Registers `displayName` and joins `tripId` through an owner-minted invite with `role`. */
export async function joinAs(
  owner: TestUser,
  tripId: string,
  role: 'editor' | 'viewer',
  displayName = role === 'editor' ? 'Eddie' : 'Vera',
): Promise<{ user: TestUser; memberId: string }> {
  const invite = await owner.agent.post(`/api/trips/${tripId}/invites`).send({ role })
  expect(invite.status).toBe(201)
  const user = await registerUser(displayName)
  const joined = await user.agent.post(`/api/invites/${invite.body.code}/accept`)
  expect(joined.status).toBe(200)
  const me = (joined.body as TripJson).people.find((p) => p.userId === user.id)!
  expect(me.role).toBe(role)
  return { user, memberId: me.id }
}
