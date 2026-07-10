import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { db } from './index.js'

/** Applies pending SQL migrations from ./drizzle (resolved from the working directory). */
export async function runMigrations(): Promise<void> {
  await migrate(db, { migrationsFolder: 'drizzle' })
}
