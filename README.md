# expense-splitter-backend

Standalone backend for the [trip-expense-splitter](../trip-expense-splitter) frontend: **Node.js + TypeScript + Express 5 + PostgreSQL (Drizzle ORM)**. It replaces the frontend's localStorage persistence with real email/password accounts, DB-backed cookie sessions, and shared trips with invite codes.

API responses match the frontend's existing TypeScript types (`lib/expense-data.ts`, `lib/trips-data.ts`) exactly: amounts as float dollars, dates as `yyyy-mm-dd` strings, trip `cover` as the Tailwind gradient class string, and `currency` as a display symbol (`'$'`). Balances and the suggested settle-up plan remain client-side computations — the backend stores raw trips, members, expenses, charges, and recorded settlement payments.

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
- Expenses carry `splitMode: 'equal' | 'shares' | 'exact'` with optional per-participant `splits` (integer share weights, or exact dollars that must sum to the total — validated in `src/routes/expenses.ts`). The payer is credited the full amount and need not be a participant, mirroring the frontend's `computeBalances`.
- Friendships are mutual and immediate (befriend by email, no request/accept step); friends can be added to trips as account-linked members.
- Non-members receive **404** (never 403) on trip-scoped routes so trip existence doesn't leak.

## API

All routes are JSON and require the session cookie except `POST /api/auth/register|login`, `GET /api/invites/:code`, and `GET /api/health`.

```
POST   /api/auth/register            {email, password, displayName}
POST   /api/auth/login               {email, password}
POST   /api/auth/logout
GET    /api/auth/me

GET    /api/trips                    → Trip[] (people/expenses/charges/settlements embedded)
POST   /api/trips                    {name, location?, startDate?, endDate?, status?,
                                      cover?, currencyCode?, ghostMembers?: [{name, color?}],
                                      memberUserIds?: string[] (friends, added as linked members)}
PATCH  /api/trips/:id                any of name/location/startDate/endDate/status/cover/currencyCode
DELETE /api/trips/:id                owner only (403 otherwise)

POST   /api/trips/:id/members        {name, color?} → ghost member, or {userId, color?} → linked friend
DELETE /api/trips/:id/members/:mid   409 if the owner or referenced by any expense/charge/settlement

POST   /api/trips/:id/expenses       {date, description, category, paidBy, amount, participants,
                                      splitMode?, splits?}
POST   /api/trips/:id/expenses/bulk  Expense[] — one transaction, all-or-nothing (CSV import)
PATCH  /api/trips/:id/expenses/:eid  partial edit; participants/splits replaced atomically
DELETE /api/trips/:id/expenses/:eid

POST   /api/trips/:id/charges        {from, to, description, amount}
DELETE /api/trips/:id/charges/:cid

POST   /api/trips/:id/settlements    {from, to, date, note?, amount} — a recorded payment
DELETE /api/trips/:id/settlements/:sid

POST   /api/trips/:id/invites        {expiresInDays?, claimMemberId?} → {code, expiresAt}
GET    /api/invites/:code            public preview → {tripName, expiresAt}
POST   /api/invites/:code/accept     joins (or claims the targeted ghost); returns the Trip

GET    /api/friends                  → Friend[]
POST   /api/friends                  {email} — mutual, immediate
POST   /api/friends/lookup           {email} → {registered, user?}
DELETE /api/friends/:userId          unfriend (trip memberships untouched)

GET    /api/health
```

## Hardening

- **Rate limiting** (`src/middleware/rate-limit.ts`): per-IP limits on `POST /api/auth/login` (10 per 15 min) and `POST /api/auth/register` (5 per hour), returning the same `{ error }` shape as every other error. Counts are in-memory — enough for a single container; a second replica would need a shared store. Disabled under tests.
- **Request logging** (`src/middleware/logging.ts`): one structured JSON line per request via pino-http, with cookie headers redacted and `/api/health` ignored. Verbosity via `LOG_LEVEL` (default `info`); 4xx log as `warn`, 5xx as `error`.
- **CI** (`.github/workflows/ci.yml`): every push/PR builds and runs the vitest + supertest suite against a Postgres 16 service container.

## Production assumptions

Cookie auth requires CORS with an **exact** origin (`CORS_ORIGIN`, never `*`) and `credentials: true`. In production, serve the app and API from sibling subdomains of one site — e.g. `app.example.com` + `api.example.com` — and set `COOKIE_DOMAIN=.example.com` so the `SameSite=Lax` session cookie is first-party for both. The server sets `secure` cookies when `NODE_ENV=production` and trusts one proxy hop for TLS termination.

If the `argon2` native install ever fails on your platform, swap `src/auth/passwords.ts` to `bcryptjs` — it is the only file that touches the hashing library.
