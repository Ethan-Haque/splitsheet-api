/**
 * Optional data stored beside an expense's money fields: the itemized bill it
 * was split from, and the foreign-currency amount it was converted from.
 *
 * Neither enters balance math. `amount_cents` (in the trip currency) and the
 * participant rows stay the only inputs to balances, so clients that ignore
 * these fields still compute the same numbers.
 */
import { z } from 'zod'
import { centsToDollars, dollarsToCents } from './constants.js'
import { validationError } from './errors.js'

/** Stored shape of `expenses.items`, in cents of the currency the bill was paid in. */
export type ItemsDb = {
  lines: { name: string; amountCents: number; people: string[] }[]
  taxCents: number
  tipCents: number
}

/** API shape of an itemized bill, in dollars of the currency it was paid in. */
export type ItemsJson = {
  lines: { name: string; amount: number; people: string[] }[]
  tax: number
  tip: number
}

/** API shape of a foreign-currency expense: what was paid and the rate to the trip currency. */
export type OriginalJson = { amount: number; currency: string; rate: number }

const moneySchema = z.number().finite()

export const itemsSchema = z.object({
  lines: z
    .array(
      z.object({
        name: z.string().trim().max(80),
        amount: moneySchema.positive('Item amounts must be above zero'),
        people: z
          .array(z.string().uuid('Unknown member'))
          .min(1, 'Every item needs at least one person')
          .max(100),
      }),
    )
    .min(1, 'Add at least one item')
    .max(100),
  tax: moneySchema.min(0).default(0),
  tip: moneySchema.min(0).default(0),
})

export const originalSchema = z.object({
  amount: moneySchema.positive('Amount must be greater than zero'),
  currency: z.string().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code'),
  rate: moneySchema.positive('Rate must be above zero').max(1_000_000_000),
})

/**
 * Checks an itemized bill against the expense it belongs to and converts it to
 * cents. Items are in the currency the bill was paid in, so their total must
 * match `paidCents` (the original amount when converted, else the amount).
 */
export function itemsToDb(
  items: z.infer<typeof itemsSchema>,
  participants: string[],
  paidCents: number,
  splitMode: string,
  fieldPrefix = '',
): ItemsDb {
  const field = `${fieldPrefix}items`
  if (splitMode !== 'exact') {
    throw validationError({ [field]: 'Itemized bills are stored as exact splits' })
  }
  const lines = items.lines.map((line) => {
    for (const p of line.people) {
      if (!participants.includes(p)) {
        throw validationError({ [field]: 'Items reference someone outside the participants' })
      }
    }
    return {
      name: line.name,
      amountCents: dollarsToCents(line.amount),
      people: [...new Set(line.people)],
    }
  })
  const taxCents = dollarsToCents(items.tax)
  const tipCents = dollarsToCents(items.tip)
  const total = lines.reduce((s, l) => s + l.amountCents, 0) + taxCents + tipCents
  if (total !== paidCents) {
    throw validationError({ [field]: 'Items, tax and tip must add up to the total' })
  }
  return { lines, taxCents, tipCents }
}

export function itemsToJson(items: ItemsDb): ItemsJson {
  return {
    lines: items.lines.map((l) => ({
      name: l.name,
      amount: centsToDollars(l.amountCents),
      people: l.people,
    })),
    tax: centsToDollars(items.taxCents),
    tip: centsToDollars(items.tipCents),
  }
}

/** Column values for a converted expense; all null when it was paid in the trip currency. */
export type OriginalDb = {
  originalAmountCents: number | null
  originalCurrency: string | null
  fxRate: string | null
}

export const NO_ORIGINAL: OriginalDb = {
  originalAmountCents: null,
  originalCurrency: null,
  fxRate: null,
}

/**
 * Checks that `amountCents` is the original amount converted at the given rate.
 * A cent of slack covers clients rounding the product as floats.
 */
export function originalToDb(
  original: z.infer<typeof originalSchema>,
  amountCents: number,
  fieldPrefix = '',
): OriginalDb {
  const originalAmountCents = dollarsToCents(original.amount)
  if (originalAmountCents <= 0) {
    throw validationError({ [`${fieldPrefix}original`]: 'Amount must be at least 0.01' })
  }
  const expected = Math.round(originalAmountCents * original.rate)
  if (Math.abs(expected - amountCents) > 1) {
    throw validationError({
      [`${fieldPrefix}original`]: 'Amount does not match the original amount at this rate',
    })
  }
  return {
    originalAmountCents,
    originalCurrency: original.currency,
    fxRate: String(original.rate),
  }
}

export function originalToJson(row: OriginalDb): OriginalJson | null {
  if (row.originalAmountCents === null || row.originalCurrency === null || row.fxRate === null) {
    return null
  }
  return {
    amount: centsToDollars(row.originalAmountCents),
    currency: row.originalCurrency,
    rate: Number(row.fxRate),
  }
}
