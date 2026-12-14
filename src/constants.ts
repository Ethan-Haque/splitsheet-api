/**
 * Values vendored from the frontend (`lib/expense-data.ts` / `lib/trips-data.ts`)
 * so API responses match its types exactly. Keep in sync with the frontend repo.
 */

export const CATEGORIES = [
  'Lodging',
  'Food',
  'Transport',
  'Activities',
  'Groceries',
  'Drinks',
  'Other',
] as const

export type Category = (typeof CATEGORIES)[number]

/** Card covers; the DB stores an index into this list, the API serves the class string. */
export const COVER_GRADIENTS = [
  'bg-linear-to-br from-sky-400 via-cyan-500 to-blue-600',
  'bg-linear-to-br from-pink-300 via-rose-400 to-fuchsia-500',
  'bg-linear-to-br from-slate-300 via-sky-300 to-indigo-400',
  'bg-linear-to-br from-teal-300 via-emerald-400 to-amber-300',
  'bg-linear-to-br from-violet-400 via-purple-400 to-indigo-500',
  'bg-linear-to-br from-amber-300 via-orange-400 to-rose-400',
] as const

export const TRIP_STATUSES = ['active', 'upcoming', 'settled'] as const

/**
 * Member avatar colors are stored as a 1-based index into the frontend's
 * palette. The `trip_members_color_range` CHECK in `db/schema.ts` hardcodes the
 * same bound; widening the palette needs a migration.
 */
export const PALETTE_SIZE = 5

/**
 * How an expense divides between its participants: equally, by integer share
 * weights, or by exact per-person amounts. Percent splits are a frontend
 * affordance compiled to `shares` (percent × 100).
 */
export const SPLIT_MODES = ['equal', 'shares', 'exact'] as const
export type SplitMode = (typeof SPLIT_MODES)[number]
export type TripStatus = (typeof TRIP_STATUSES)[number]

/**
 * Ranked lowest to highest: a viewer reads and comments, an editor also
 * changes money rows, the owner also manages the sheet, its people and history.
 */
export const MEMBER_ROLES = ['viewer', 'editor', 'owner'] as const
export type MemberRole = (typeof MEMBER_ROLES)[number]

/**
 * A recorded payment counts toward balances as soon as it exists, but stays
 * `pending` until its payee confirms it. A `disputed` one (the payee says it
 * never arrived) drops out of the balance math until it is fixed or confirmed.
 */
export const SETTLEMENT_STATUSES = ['pending', 'confirmed', 'disputed'] as const
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number]

/** The frontend's `currency` field is a display symbol, not an ISO code. */
const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  CAD: '$',
  AUD: '$',
  NZD: '$',
  MXN: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  INR: '₹',
  KRW: '₩',
  BRL: 'R$',
}

/** Codes a trip may use; mirrored in the frontend's `CURRENCIES` list. */
export const CURRENCY_CODES = Object.keys(CURRENCY_SYMBOLS)

export function currencySymbol(code: string): string {
  return CURRENCY_SYMBOLS[code] ?? '$'
}

/** Same rounding as the frontend's `round2`; `balances.ts` re-exports this. */
export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

export function dollarsToCents(dollars: number): number {
  return Math.round(round2(dollars) * 100)
}

export function centsToDollars(cents: number): number {
  return cents / 100
}
