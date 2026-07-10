import { buildApp } from './app.js'
import { config } from './config.js'
import { runMigrations } from './db/migrate.js'

try {
  await runMigrations()
} catch (err) {
  // Fail the deploy loudly rather than serving requests against a stale schema.
  console.error('Database migration failed:', err)
  process.exit(1)
}

const app = buildApp()

app.listen(config.port, () => {
  console.log(`expense-splitter API listening on http://localhost:${config.port}`)
})
