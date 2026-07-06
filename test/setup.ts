import { sql } from 'drizzle-orm'
import { afterAll, beforeEach } from 'vitest'
import { db, pool } from '../src/db/index.js'

beforeEach(async () => {
  await db.execute(sql`
    TRUNCATE TABLE
      trip_invites, expense_participants, expenses, charges,
      trip_members, trips, sessions, users
    CASCADE
  `)
})

afterAll(async () => {
  await pool.end()
})
