import { sql } from 'drizzle-orm'
import { afterAll, beforeEach } from 'vitest'
import { db, pool } from '../src/db/index.js'

beforeEach(async () => {
  // Every table listed explicitly, even though CASCADE would reach most of
  // them through trips/users: a future table with no FK path back would
  // otherwise leak rows between tests without anything failing.
  await db.execute(sql`
    TRUNCATE TABLE
      trip_invites, expense_comments, expense_participants, expenses,
      charges, settlements, activity_log, trip_members, trips,
      friendships, sessions, users
    CASCADE
  `)
})

afterAll(async () => {
  await pool.end()
})
