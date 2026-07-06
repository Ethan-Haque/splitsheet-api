import { sql } from 'drizzle-orm'
import { Router } from 'express'
import { db } from '../db/index.js'

export const healthRouter: Router = Router()

healthRouter.get('/', async (_req, res) => {
  await db.execute(sql`select 1`)
  res.json({ ok: true })
})
