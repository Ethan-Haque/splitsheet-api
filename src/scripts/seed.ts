/**
 * Recreates the frontend's DEMO_TRIPS (lib/trips-data.ts) under a demo user.
 * Re-runnable: wipes the demo user and their trips first.
 *
 *   npm run db:seed
 *   → login as maya@example.com / demo-password
 */
import { eq, inArray } from 'drizzle-orm'
import { dollarsToCents, type Category, type TripStatus } from '../constants.js'
import { db, pool } from '../db/index.js'
import { hashPassword } from '../auth/passwords.js'
import {
  charges,
  expenseParticipants,
  expenses,
  tripInvites,
  tripMembers,
  trips,
  users,
} from '../db/schema.js'

export const DEMO_EMAIL = 'maya@example.com'
export const DEMO_PASSWORD = 'demo-password'

type RosterKey = 'p1' | 'p2' | 'p3' | 'p4' | 'p5'

const ROSTER: Record<RosterKey, { name: string; color: number }> = {
  p1: { name: 'Maya', color: 1 },
  p2: { name: 'Leo', color: 2 },
  p3: { name: 'Priya', color: 3 },
  p4: { name: 'Sam', color: 4 },
  p5: { name: 'Noah', color: 5 },
}

type FixtureExpense = {
  date: string
  description: string
  category: Category
  paidBy: RosterKey
  amount: number
  participants: RosterKey[]
}

type FixtureCharge = {
  from: RosterKey
  to: RosterKey
  description: string
  amount: number
}

type FixtureTrip = {
  name: string
  location: string
  startDate: string
  endDate: string
  coverIndex: number
  status: TripStatus
  people: RosterKey[]
  expenses: FixtureExpense[]
  charges: FixtureCharge[]
}

/**
 * Verbatim from the frontend's DEMO_TRIPS. Left unformatted: one row per
 * expense keeps the fixtures readable as a table.
 */
// prettier-ignore
const FIXTURE_TRIPS: FixtureTrip[] = [
  {
    name: 'Amalfi Coast',
    location: 'Positano, Italy',
    startDate: '2026-06-12',
    endDate: '2026-06-16',
    coverIndex: 0,
    status: 'active',
    people: ['p1', 'p2', 'p3', 'p4'],
    expenses: [
      { date: '2026-06-12', description: 'Cliffside villa — 4 nights', category: 'Lodging', paidBy: 'p1', amount: 1840, participants: ['p1', 'p2', 'p3', 'p4'] },
      { date: '2026-06-12', description: 'Airport transfer van', category: 'Transport', paidBy: 'p2', amount: 160, participants: ['p1', 'p2', 'p3', 'p4'] },
      { date: '2026-06-13', description: 'Welcome dinner in Positano', category: 'Food', paidBy: 'p3', amount: 312.5, participants: ['p1', 'p2', 'p3', 'p4'] },
      { date: '2026-06-13', description: 'Market groceries', category: 'Groceries', paidBy: 'p4', amount: 96.4, participants: ['p1', 'p2', 'p3', 'p4'] },
      { date: '2026-06-14', description: 'Private boat to Capri', category: 'Activities', paidBy: 'p1', amount: 540, participants: ['p1', 'p2', 'p3'] },
      { date: '2026-06-14', description: 'Limoncello tasting', category: 'Drinks', paidBy: 'p2', amount: 84, participants: ['p2', 'p3', 'p4'] },
      { date: '2026-06-15', description: 'Lunch at Da Adolfo', category: 'Food', paidBy: 'p4', amount: 208.75, participants: ['p1', 'p2', 'p3', 'p4'] },
      { date: '2026-06-15', description: 'Scooter rental', category: 'Transport', paidBy: 'p3', amount: 120, participants: ['p3', 'p4'] },
    ],
    charges: [
      { from: 'p4', to: 'p1', description: 'Covered your spa treatment', amount: 65 },
      { from: 'p2', to: 'p3', description: 'Concert ticket resale', amount: 45 },
    ],
  },
  {
    name: 'Tokyo Cherry Blossoms',
    location: 'Tokyo, Japan',
    startDate: '2026-03-28',
    endDate: '2026-04-04',
    coverIndex: 1,
    status: 'upcoming',
    people: ['p1', 'p2', 'p5'],
    expenses: [
      { date: '2026-03-28', description: 'Shinjuku hotel — 6 nights', category: 'Lodging', paidBy: 'p1', amount: 1620, participants: ['p1', 'p2', 'p5'] },
      { date: '2026-03-28', description: 'JR Rail passes', category: 'Transport', paidBy: 'p5', amount: 630, participants: ['p1', 'p2', 'p5'] },
      { date: '2026-03-29', description: 'Tsukiji sushi breakfast', category: 'Food', paidBy: 'p2', amount: 142, participants: ['p1', 'p2', 'p5'] },
    ],
    charges: [],
  },
  {
    name: 'Banff Ski Week',
    location: 'Banff, Canada',
    startDate: '2026-01-18',
    endDate: '2026-01-24',
    coverIndex: 2,
    status: 'settled',
    people: ['p1', 'p2', 'p3', 'p4', 'p5'],
    expenses: [
      { date: '2026-01-18', description: 'Mountain chalet — 6 nights', category: 'Lodging', paidBy: 'p3', amount: 2450, participants: ['p1', 'p2', 'p3', 'p4', 'p5'] },
      { date: '2026-01-19', description: 'Lift tickets (5-day)', category: 'Activities', paidBy: 'p1', amount: 1375, participants: ['p1', 'p2', 'p3', 'p4', 'p5'] },
      { date: '2026-01-19', description: 'Ski & boot rentals', category: 'Activities', paidBy: 'p5', amount: 640, participants: ['p1', 'p2', 'p4', 'p5'] },
      { date: '2026-01-20', description: 'Grocery haul', category: 'Groceries', paidBy: 'p2', amount: 288.3, participants: ['p1', 'p2', 'p3', 'p4', 'p5'] },
      { date: '2026-01-22', description: 'Après-ski dinner', category: 'Food', paidBy: 'p4', amount: 410.6, participants: ['p1', 'p2', 'p3', 'p4', 'p5'] },
    ],
    charges: [
      { from: 'p1', to: 'p5', description: 'Split the goggles I borrowed', amount: 38 },
    ],
  },
  {
    name: 'Tulum Getaway',
    location: 'Tulum, Mexico',
    startDate: '2025-11-06',
    endDate: '2025-11-11',
    coverIndex: 3,
    status: 'settled',
    people: ['p1', 'p3', 'p4'],
    expenses: [
      { date: '2025-11-06', description: 'Beach cabana — 5 nights', category: 'Lodging', paidBy: 'p4', amount: 1290, participants: ['p1', 'p3', 'p4'] },
      { date: '2025-11-07', description: 'Cenote diving tour', category: 'Activities', paidBy: 'p1', amount: 345, participants: ['p1', 'p3', 'p4'] },
      { date: '2025-11-08', description: 'Seafood dinner on the beach', category: 'Food', paidBy: 'p3', amount: 226.4, participants: ['p1', 'p3', 'p4'] },
    ],
    charges: [],
  },
]

async function wipeDemoUser(): Promise<void> {
  const [existing] = await db.select().from(users).where(eq(users.email, DEMO_EMAIL))
  if (!existing) return
  const demoTrips = await db
    .select({ id: trips.id })
    .from(trips)
    .where(eq(trips.createdBy, existing.id))
  const tripIds = demoTrips.map((t) => t.id)
  await db.transaction(async (tx) => {
    if (tripIds.length > 0) {
      await tx.delete(charges).where(inArray(charges.tripId, tripIds))
      await tx.delete(expenses).where(inArray(expenses.tripId, tripIds)) // cascades participants
      await tx.delete(tripInvites).where(inArray(tripInvites.tripId, tripIds))
      await tx.delete(tripMembers).where(inArray(tripMembers.tripId, tripIds))
      await tx.delete(trips).where(inArray(trips.id, tripIds))
    }
    await tx.delete(users).where(eq(users.id, existing.id)) // cascades sessions
  })
}

async function seed(): Promise<void> {
  await wipeDemoUser()

  const [maya] = await db
    .insert(users)
    .values({
      email: DEMO_EMAIL,
      passwordHash: await hashPassword(DEMO_PASSWORD),
      displayName: ROSTER.p1.name,
      emailVerifiedAt: new Date(),
    })
    .returning()

  for (const fixture of FIXTURE_TRIPS) {
    await db.transaction(async (tx) => {
      const [trip] = await tx
        .insert(trips)
        .values({
          name: fixture.name,
          location: fixture.location,
          startDate: fixture.startDate,
          endDate: fixture.endDate,
          status: fixture.status,
          coverIndex: fixture.coverIndex,
          createdBy: maya!.id,
        })
        .returning()

      const memberIds = new Map<RosterKey, string>()
      for (const key of fixture.people) {
        const [member] = await tx
          .insert(tripMembers)
          .values({
            tripId: trip!.id,
            userId: key === 'p1' ? maya!.id : null, // everyone but Maya is a ghost
            name: ROSTER[key].name,
            color: ROSTER[key].color,
            role: key === 'p1' ? 'owner' : 'editor',
          })
          .returning({ id: tripMembers.id })
        memberIds.set(key, member!.id)
      }
      const memberId = (key: RosterKey): string => {
        const id = memberIds.get(key)
        if (!id) throw new Error(`Fixture references ${key} outside trip roster`)
        return id
      }

      for (const e of fixture.expenses) {
        const [expense] = await tx
          .insert(expenses)
          .values({
            tripId: trip!.id,
            date: e.date,
            description: e.description,
            category: e.category,
            paidBy: memberId(e.paidBy),
            amountCents: dollarsToCents(e.amount),
          })
          .returning({ id: expenses.id })
        await tx.insert(expenseParticipants).values(
          e.participants.map((p) => ({
            expenseId: expense!.id,
            memberId: memberId(p),
          })),
        )
      }

      for (const c of fixture.charges) {
        await tx.insert(charges).values({
          tripId: trip!.id,
          fromMember: memberId(c.from),
          toMember: memberId(c.to),
          description: c.description,
          amountCents: dollarsToCents(c.amount),
        })
      }
    })
  }

  console.log(
    `Seeded ${FIXTURE_TRIPS.length} demo trips for ${DEMO_EMAIL} (password: ${DEMO_PASSWORD})`,
  )
}

seed()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => pool.end())
