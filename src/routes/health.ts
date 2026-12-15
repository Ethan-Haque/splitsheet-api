import { sql } from 'drizzle-orm'
import { Router } from 'express'
import { vision } from '../config.js'
import { db } from '../db/index.js'

export const healthRouter: Router = Router()

healthRouter.get('/', async (_req, res) => {
  await db.execute(sql`select 1`)
  // Optional features the app shows only when the server can serve them.
  res.json({ ok: true, features: { receiptScan: !!vision.apiKey } })
})
