import { eq } from 'drizzle-orm'
import type { Db, Tx } from './index.js'
import { trips } from './schema.js'

/**
 * Bumps a trip's updated_at. Called inside every transaction that mutates a
 * trip's children (expenses, charges, settlements, members), so clients can
 * poll GET /trips/:id?since=<updatedAt> cheaply.
 */
export async function touchTrip(dbx: Db | Tx, tripId: string): Promise<void> {
  await dbx.update(trips).set({ updatedAt: new Date() }).where(eq(trips.id, tripId))
}
