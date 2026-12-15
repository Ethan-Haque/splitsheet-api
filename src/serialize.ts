import { asc, desc, eq, inArray } from 'drizzle-orm'
import { computeBalances, round2 } from './balances.js'
import {
  COVER_GRADIENTS,
  centsToDollars,
  currencySymbol,
  type MemberRole,
  type SettlementStatus,
} from './constants.js'
import { itemsToJson, originalToJson, type ItemsJson, type OriginalJson } from './expense-extras.js'
import { db, type Db, type Tx } from './db/index.js'
import {
  charges,
  expenseComments,
  expenseParticipants,
  expenses,
  settlements,
  tripMembers,
  trips,
} from './db/schema.js'

/**
 * JSON shapes mirroring the frontend types in `lib/expense-data.ts` /
 * `lib/trips-data.ts`: dollars as floats, dates as yyyy-mm-dd strings,
 * `cover` as the gradient class string, `currency` as a display symbol.
 */

export type PersonJson = {
  id: string
  name: string
  color: number
  /** Account id of the linked user, or null for ghost members. */
  userId: string | null
  role: MemberRole
}

export type ExpenseJson = {
  id: string
  date: string
  description: string
  category: string
  paidBy: string
  amount: number
  participants: string[]
  splitMode: string
  /** Per-member share weights ('shares') or dollars ('exact'); absent for 'equal'. */
  splits?: Record<string, number>
  /** Path to an uploaded receipt image; absent when there is none. */
  receiptUrl?: string
  /** The itemized bill the exact split came from; absent when not itemized. */
  items?: ItemsJson
  /** What was paid in a foreign currency; absent when paid in the trip currency. */
  original?: OriginalJson
}

/** The per-participant columns needed to serialize an expense's split. */
export type ParticipantRow = {
  memberId: string
  shareUnits: number | null
  amountCents: number | null
}

export type ChargeJson = {
  id: string
  from: string
  to: string
  description: string
  amount: number
}

/** A recorded payment: `from` paid `to` to settle up. */
export type SettlementJson = {
  id: string
  from: string
  to: string
  date: string
  note: string
  amount: number
  status: SettlementStatus
  /** Member who recorded it; null for rows from before this was tracked. */
  recordedBy: string | null
  /** ISO timestamp of the payee's confirmation, or of an auto-confirm. */
  confirmedAt: string | null
}

/** A comment on an expense. Author identity is denormalized at write time. */
export type CommentJson = {
  id: string
  expenseId: string
  /** Author's trip-member id; null if they were later removed from the trip. */
  authorMemberId: string | null
  /** Author's account id; null if the account was deleted. Used for the
      author-or-owner delete check on the client. */
  authorUserId: string | null
  authorName: string
  authorColor: number
  body: string
  createdAt: string
}

export function commentJson(row: typeof expenseComments.$inferSelect): CommentJson {
  return {
    id: row.id,
    expenseId: row.expenseId,
    authorMemberId: row.authorMemberId,
    authorUserId: row.authorUserId,
    authorName: row.authorName,
    authorColor: row.authorColor,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  }
}

export type TripJson = {
  id: string
  name: string
  location: string
  startDate: string
  endDate: string
  cover: string
  status: string
  currency: string
  currencyCode: string
  /** Overall spending target in dollars; null = no budget. */
  budget: number | null
  /** Per-category caps in dollars; omitted when none are set. */
  categoryBudgets?: Record<string, number>
  /** ISO timestamp, bumped by any mutation to the trip or its children;
      clients echo it back as ?since= to poll cheaply. */
  updatedAt: string
  people: PersonJson[]
  expenses: ExpenseJson[]
  charges: ChargeJson[]
  settlements: SettlementJson[]
}

/** Dashboard shape: trip metadata plus the caller's stats, without the
    expense/charge/settlement lists. */
export type TripSummaryJson = Omit<TripJson, 'expenses' | 'charges' | 'settlements'> & {
  /** Sum of all expenses, in dollars. */
  total: number
  /** Number of expenses. */
  entries: number
  /** The caller's member row id (null should not happen for a member). */
  myMemberId: string | null
  /** The caller's net balance (positive = they are owed), matching the
      frontend's computeBalances to the cent. */
  myBalance: number
  /** Every member's net balance by member id, rounded to the cent, so the
      dashboard can run the trip page's settle-up plan without the expenses.
      Empty when the caller is not a member. */
  balances: Record<string, number>
}

export function expenseJson(
  row: typeof expenses.$inferSelect,
  participants: ParticipantRow[],
): ExpenseJson {
  let splits: Record<string, number> | undefined
  if (row.splitMode === 'shares') {
    splits = Object.fromEntries(participants.map((p) => [p.memberId, p.shareUnits ?? 1]))
  } else if (row.splitMode === 'exact') {
    splits = Object.fromEntries(
      participants.map((p) => [p.memberId, centsToDollars(p.amountCents ?? 0)]),
    )
  }
  const original = originalToJson(row)
  return {
    id: row.id,
    date: row.date,
    description: row.description,
    category: row.category,
    paidBy: row.paidBy,
    amount: centsToDollars(row.amountCents),
    participants: participants.map((p) => p.memberId),
    splitMode: row.splitMode,
    ...(splits ? { splits } : {}),
    ...(row.receiptUrl ? { receiptUrl: row.receiptUrl } : {}),
    ...(row.items ? { items: itemsToJson(row.items) } : {}),
    ...(original ? { original } : {}),
  }
}

/** Converts a stored { category: cents } map to dollars for the API. */
function categoryBudgetsToDollars(caps: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(caps).map(([category, cents]) => [category, centsToDollars(cents)]),
  )
}

export function chargeJson(row: typeof charges.$inferSelect): ChargeJson {
  return {
    id: row.id,
    from: row.fromMember,
    to: row.toMember,
    description: row.description,
    amount: centsToDollars(row.amountCents),
  }
}

export function settlementJson(row: typeof settlements.$inferSelect): SettlementJson {
  return {
    id: row.id,
    from: row.fromMember,
    to: row.toMember,
    date: row.date,
    note: row.note,
    amount: centsToDollars(row.amountCents),
    status: row.status,
    recordedBy: row.recordedBy,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
  }
}

/** Loads full Trip JSON for the given trip ids, newest-created trip first. */
export async function loadTripsJson(dbx: Db | Tx, tripIds: string[]): Promise<TripJson[]> {
  if (tripIds.length === 0) return []

  // Sequential on purpose: `dbx` may be a transaction, whose single client
  // cannot run queries concurrently.
  const tripRows = await dbx
    .select()
    .from(trips)
    .where(inArray(trips.id, tripIds))
    .orderBy(desc(trips.createdAt))
  const memberRows = await dbx
    .select()
    .from(tripMembers)
    .where(inArray(tripMembers.tripId, tripIds))
    .orderBy(asc(tripMembers.createdAt))
  const expenseRows = await dbx
    .select()
    .from(expenses)
    .where(inArray(expenses.tripId, tripIds))
    .orderBy(asc(expenses.date), asc(expenses.createdAt))
  const chargeRows = await dbx
    .select()
    .from(charges)
    .where(inArray(charges.tripId, tripIds))
    .orderBy(asc(charges.createdAt))
  const settlementRows = await dbx
    .select()
    .from(settlements)
    .where(inArray(settlements.tripId, tripIds))
    .orderBy(asc(settlements.date), asc(settlements.createdAt))

  const expenseIds = expenseRows.map((e) => e.id)
  const participantRows =
    expenseIds.length === 0
      ? []
      : await dbx
          .select()
          .from(expenseParticipants)
          .where(inArray(expenseParticipants.expenseId, expenseIds))
          .orderBy(asc(expenseParticipants.createdAt))

  const participantsByExpense = new Map<string, ParticipantRow[]>()
  for (const p of participantRows) {
    const list = participantsByExpense.get(p.expenseId) ?? []
    list.push(p)
    participantsByExpense.set(p.expenseId, list)
  }

  return tripRows.map((trip) => ({
    id: trip.id,
    name: trip.name,
    location: trip.location,
    startDate: trip.startDate,
    endDate: trip.endDate,
    cover: COVER_GRADIENTS[trip.coverIndex] ?? COVER_GRADIENTS[0],
    status: trip.status,
    currency: currencySymbol(trip.currencyCode),
    currencyCode: trip.currencyCode,
    budget: trip.budgetCents === null ? null : centsToDollars(trip.budgetCents),
    ...(trip.categoryBudgets && Object.keys(trip.categoryBudgets).length > 0
      ? { categoryBudgets: categoryBudgetsToDollars(trip.categoryBudgets) }
      : {}),
    updatedAt: trip.updatedAt.toISOString(),
    people: memberRows
      .filter((m) => m.tripId === trip.id)
      .map((m) => ({
        id: m.id,
        name: m.name,
        color: m.color,
        userId: m.userId,
        role: m.role,
      })),
    expenses: expenseRows
      .filter((e) => e.tripId === trip.id)
      .map((e) => expenseJson(e, participantsByExpense.get(e.id) ?? [])),
    charges: chargeRows.filter((c) => c.tripId === trip.id).map(chargeJson),
    settlements: settlementRows.filter((s) => s.tripId === trip.id).map(settlementJson),
  }))
}

export async function loadTripJson(dbx: Db | Tx, tripId: string): Promise<TripJson> {
  const [trip] = await loadTripsJson(dbx, [tripId])
  if (!trip) throw new Error(`Trip ${tripId} not found while serializing`)
  return trip
}

/** All trips the user belongs to, in full Trip shape, newest first. */
export async function loadUserTripsJson(userId: string): Promise<TripJson[]> {
  const memberships = await db
    .select({ tripId: tripMembers.tripId })
    .from(tripMembers)
    .where(eq(tripMembers.userId, userId))
  return loadTripsJson(
    db,
    memberships.map((m) => m.tripId),
  )
}

/**
 * Slim dashboard summaries for all the user's trips.
 *
 * The response is small, but the work behind it is not: this hydrates every
 * expense, participant, charge, and settlement across every trip the user
 * belongs to, then discards them to return a few numbers per trip. That is the
 * price of running the vendored frontend balance math server-side, which is
 * what makes `myBalance` match the trip screen to the cent.
 *
 * It is bounded by one user's own data and fine at the scale this deploys at.
 * If a user ever accumulates enough trips or expenses for it to hurt, replace
 * `total`/`entries` with SQL aggregates and compute `myBalance` per trip.
 */
export async function loadTripSummariesJson(userId: string): Promise<TripSummaryJson[]> {
  const tripsJson = await loadUserTripsJson(userId)
  return tripsJson.map((trip) => {
    const { expenses: tripExpenses, charges: _c, settlements: _s, ...meta } = trip
    const me = trip.people.find((p) => p.userId === userId) ?? null
    const balances = me ? computeBalances(trip) : null
    return {
      ...meta,
      total: round2(tripExpenses.reduce((sum, e) => sum + e.amount, 0)),
      entries: tripExpenses.length,
      myMemberId: me?.id ?? null,
      myBalance: me && balances ? round2(balances[me.id] ?? 0) : 0,
      balances: balances
        ? Object.fromEntries(trip.people.map((p) => [p.id, round2(balances[p.id] ?? 0)]))
        : {},
    }
  })
}
