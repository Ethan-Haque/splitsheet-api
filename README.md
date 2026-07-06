# expense-splitter-backend

Standalone backend for the [trip-expense-splitter](../trip-expense-splitter) frontend: **Node.js + TypeScript + Express 5 + PostgreSQL (Drizzle ORM)**. It replaces the frontend's localStorage persistence with real email/password accounts, DB-backed cookie sessions, and shared trips with invite codes.

API responses match the frontend's existing TypeScript types (`lib/expense-data.ts`, `lib/trips-data.ts`) exactly: amounts as float dollars, dates as `yyyy-mm-dd` strings, trip `cover` as the Tailwind gradient class string, and `currency` as a display symbol (`'$'`). Balances and settlements remain client-side computations — the backend stores only raw trips, members, expenses, and charges.

## Setup

Prerequisites: Node 20+, Docker.

```sh
cp .env.example .env      # defaults work for local dev
npm install
docker compose up -d      # Postgres 16 on localhost:5433
npm run db:migrate        # apply migrations
npm run db:seed           # demo data: maya@example.com / demo-password
npm run dev               # API on http://localhost:4000
```

The frontend is expected on `http://localhost:3000` (`CORS_ORIGIN`).

### Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev` | tsx watch mode |
| `npm run build` / `npm start` | compile to `dist/` and run it |
| `npm run db:generate` | generate a migration from `src/db/schema.ts` |
| `npm run db:migrate` | apply migrations |
| `npm run db:seed` | recreate the frontend's four demo trips under `maya@example.com` |
| `npm test` | vitest + supertest against `DATABASE_URL_TEST` (auto-created and migrated) |

## Architecture

- `src/app.ts` — Express app factory (exported for tests); `src/index.ts` boots it.
- `src/db/schema.ts` — Drizzle schema; migrations in `drizzle/`. UUID PKs, timestamptz `created_at`/`updated_at`, snake_case.
- `src/auth/` — argon2 password hashing; DB-backed sessions (random 256-bit token, only its SHA-256 stored) in an `httpOnly` + `SameSite=Lax` cookie with a sliding 30-day expiry; `requireUser` and `requireTripMember` guards.
- `src/routes/` — trips, members, expenses, charges, invites; every body validated with zod (400s carry field-level errors as `{ error, fields }`).
- `src/serialize.ts` — DB rows → frontend `Trip` JSON. **Money is stored as integer cents** and converted to/from float dollars at the API boundary; the DB stores an ISO currency code (`USD`) and serves the symbol.

### Data model notes

- `trip_members` replaces the frontend's embedded `Person`; the member row id **is** `Person.id`. `user_id` is nullable — null means a **ghost member** (someone on the trip without an account).
- Invites: `POST /api/trips/:tripId/invites` returns a copy-paste join code (no email sending). If the invite carries `claimMemberId`, the accepting user claims that ghost row, so its expense history attaches to their account.
- Splits are equal by definition (no per-share amounts) — the payer is credited the full amount and need not be a participant, mirroring the frontend's `computeBalances`.
- Non-members receive **404** (never 403) on trip-scoped routes so trip existence doesn't leak.

## API

All routes are JSON and require the session cookie except `POST /api/auth/register|login` and `GET /api/health`.

```
POST   /api/auth/register            {email, password, displayName}
POST   /api/auth/login               {email, password}
POST   /api/auth/logout
GET    /api/auth/me

GET    /api/trips                    → Trip[] (people/expenses/charges embedded)
POST   /api/trips                    {name, location?, startDate?, endDate?, status?,
                                      cover?, currencyCode?, ghostMembers?: [{name, color?}]}
PATCH  /api/trips/:id                any of name/location/startDate/endDate/status/cover
DELETE /api/trips/:id                owner only (403 otherwise)

POST   /api/trips/:id/members        {name, color?} → ghost member
DELETE /api/trips/:id/members/:mid   409 if referenced by any expense or charge, or owner

POST   /api/trips/:id/expenses       {date, description, category, paidBy, amount, participants}
POST   /api/trips/:id/expenses/bulk  Expense[] — one transaction, all-or-nothing (CSV import)
PATCH  /api/trips/:id/expenses/:eid  partial edit; participants replaced atomically
DELETE /api/trips/:id/expenses/:eid

POST   /api/trips/:id/charges        {from, to, description, amount}
DELETE /api/trips/:id/charges/:cid

POST   /api/trips/:id/invites        {expiresInDays?, claimMemberId?} → {code, expiresAt}
POST   /api/invites/:code/accept     joins (or claims the targeted ghost); returns the Trip

GET    /api/health
```

## Production assumptions

Cookie auth requires CORS with an **exact** origin (`CORS_ORIGIN`, never `*`) and `credentials: true`. In production, serve the app and API from sibling subdomains of one site — e.g. `app.example.com` + `api.example.com` — and set `COOKIE_DOMAIN=.example.com` so the `SameSite=Lax` session cookie is first-party for both. The server sets `secure` cookies when `NODE_ENV=production` and trusts one proxy hop for TLS termination.

If the `argon2` native install ever fails on your platform, swap `src/auth/passwords.ts` to `bcryptjs` — it is the only file that touches the hashing library.
