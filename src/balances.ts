/**
 * The frontend's balance math (lib/expense-data.ts), vendored so
 * server-computed balances (trip summaries) match what the trip screen shows.
 * Keep in sync with the frontend.
 */
import { round2 } from './constants.js'
import type { TripJson } from './serialize.js'

// Re-exported so callers of the balance math get the rounding that goes with
// it; `constants.ts` owns the single definition.
export { round2 }

/**
 * How far a set of balances may net away from zero before it counts as wrong.
 * Half a cent, because `shareOf` divides equal splits as floats (see below) and
 * an amount that does not divide evenly leaves a sub-cent residue behind.
 */
export const BALANCE_EPSILON = 0.005

type ExpenseJson = TripJson['expenses'][number]

export function shareOf(expense: ExpenseJson, personId: string): number {
  if (!expense.participants.includes(personId)) return 0
  if (expense.splitMode === 'exact') return expense.splits?.[personId] ?? 0
  if (expense.splitMode === 'shares') {
    return (sharesSplitCents(expense)[personId] ?? 0) / 100
  }
  // Float divide on purpose, to match the frontend so both round to the same
  // cent. Uneven splits spread the sub-cent remainder across everyone instead
  // of giving it to one person (unlike `shares`).
  return expense.amount / expense.participants.length
}

/** Largest-remainder weighted split over (fraction desc, member id) order. */
function sharesSplitCents(expense: ExpenseJson): Record<string, number> {
  const totalCents = Math.round(round2(expense.amount) * 100)
  const ids = [...expense.participants].sort()
  const weights = ids.map((id) => expense.splits?.[id] ?? 0)
  const totalWeight = weights.reduce((s, w) => s + w, 0)
  const out: Record<string, number> = {}
  if (totalWeight <= 0) {
    for (const id of ids) out[id] = 0
    return out
  }
  const raw = ids.map((_, i) => (totalCents * weights[i]!) / totalWeight)
  let remainder = totalCents
  for (const [i, id] of ids.entries()) {
    out[id] = Math.floor(raw[i]!)
    remainder -= out[id]!
  }
  const byRemainder = ids
    .map((id, i) => ({ id, frac: raw[i]! - Math.floor(raw[i]!) }))
    .sort((a, b) => b.frac - a.frac || (a.id < b.id ? -1 : 1))
  for (const { id } of byRemainder) {
    if (remainder <= 0) break
    out[id]! += 1
    remainder -= 1
  }
  return out
}

export function computeBalances(data: TripJson): Record<string, number> {
  const bal: Record<string, number> = {}
  for (const p of data.people) bal[p.id] = 0
  for (const e of data.expenses) {
    if (bal[e.paidBy] !== undefined) bal[e.paidBy]! += e.amount
    for (const pid of e.participants) {
      if (bal[pid] !== undefined) bal[pid]! -= shareOf(e, pid)
    }
  }
  for (const c of data.charges) {
    if (bal[c.from] !== undefined) bal[c.from]! -= c.amount
    if (bal[c.to] !== undefined) bal[c.to]! += c.amount
  }
  for (const s of data.settlements) {
    // The payee says it never arrived: it stops counting until resolved.
    if (s.status === 'disputed') continue
    if (bal[s.from] !== undefined) bal[s.from]! += s.amount
    if (bal[s.to] !== undefined) bal[s.to]! -= s.amount
  }
  return bal
}
