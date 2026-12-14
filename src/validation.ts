import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { PALETTE_SIZE, dollarsToCents } from './constants.js'
import type { Db, Tx } from './db/index.js'
import { tripMembers } from './db/schema.js'
import { validationError } from './errors.js'

function isRealDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

/** Date-only ISO string, matching the frontend's yyyy-mm-dd convention. */
export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use yyyy-mm-dd')
  .refine(isRealDate, 'Not a real calendar date')

export const colorSchema = z.number().int().min(1).max(PALETTE_SIZE)

export const descriptionSchema = z.string().trim().min(1, 'Description is required').max(500)

export const nameSchema = z.string().trim().min(1, 'Name is required').max(100)

export const amountSchema = z
  .number({ invalid_type_error: 'Amount must be a number' })
  .finite('Amount must be a number')
  .positive('Amount must be greater than zero')

/** Converts float dollars to stored cents; sub-cent amounts round to zero → 400. */
export function amountToCents(amount: number, field: string): number {
  const cents = dollarsToCents(amount)
  if (cents <= 0) throw validationError({ [field]: 'Amount must be at least 0.01' })
  return cents
}

/** Ids of every member of a trip, for validating member references in bodies. */
export async function tripMemberIds(dbx: Db | Tx, tripId: string): Promise<Set<string>> {
  const rows = await dbx
    .select({ id: tripMembers.id })
    .from(tripMembers)
    .where(eq(tripMembers.tripId, tripId))
  return new Set(rows.map((r) => r.id))
}

/** Member names by id, for denormalizing counterparties into activity entries. */
export async function tripMemberNames(dbx: Db | Tx, tripId: string): Promise<Map<string, string>> {
  const rows = await dbx
    .select({ id: tripMembers.id, name: tripMembers.name })
    .from(tripMembers)
    .where(eq(tripMembers.tripId, tripId))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** Name and linked account (null for a ghost) of every member of the trip. */
export async function tripMemberInfo(
  dbx: Db | Tx,
  tripId: string,
): Promise<Map<string, { name: string; userId: string | null }>> {
  const rows = await dbx
    .select({ id: tripMembers.id, name: tripMembers.name, userId: tripMembers.userId })
    .from(tripMembers)
    .where(eq(tripMembers.tripId, tripId))
  return new Map(rows.map((r) => [r.id, { name: r.name, userId: r.userId }]))
}

/** Throws a field-level 400 if `memberId` is not a member of the trip. */
export function assertMember(members: Set<string>, memberId: string, field: string): void {
  if (!members.has(memberId)) {
    throw validationError({ [field]: 'Not a member of this trip' })
  }
}
