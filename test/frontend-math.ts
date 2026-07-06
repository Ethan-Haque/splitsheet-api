/**
 * The frontend's balance math (lib/expense-data.ts), vendored so tests can
 * prove API responses survive `computeBalances` + BALANCE_EPSILON unchanged.
 */
import type { TripJson } from '../src/serialize.js'

export const BALANCE_EPSILON = 0.005

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

function shareOf(expense: TripJson['expenses'][number], personId: string): number {
  if (!expense.participants.includes(personId)) return 0
  if (expense.participants.length === 0) return 0
  return expense.amount / expense.participants.length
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
  return bal
}
