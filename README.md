# splitsheet-api

Backend for **SplitSheet**, a trip expense splitter: **Node.js + TypeScript + Express 5 + PostgreSQL (Drizzle ORM)**. It replaces the localStorage persistence of the [web app](https://github.com/Ethan-Haque/splitsheet-web) with real email/password accounts, DB-backed cookie sessions, shared trips with invite codes, and live multi-user editing over SSE.

API responses match the frontend's existing TypeScript types (`lib/expense-data.ts`, `lib/trips-data.ts`) exactly: amounts as float dollars, dates as `yyyy-mm-dd` strings, trip `cover` as the Tailwind gradient class string, and `currency` as a display symbol (`'$'`). Balances and the suggested settle-up plan remain client-side computations — the backend stores raw trips, members, expenses, charges, and recorded settlement payments.

## Features

- **Shared trips** with per-trip members and invite links the owner can copy or have emailed, list and revoke.
- **Email** via Maileroo: sign-up requires confirming your address, forgotten passwords reset by emailed link, invites go straight to the invitee, and friends hear when they're added to a trip.
- **Roles**: a viewer reads and comments; an editor also adds, edits and deletes expenses, charges and payments; the owner also manages trip settings, people, roles, invites and history. Plain invite links grant view-only by default; claim links grant edit. Checked server-side on every route (403).
- **Revision history**: every mutation stores row-level before/after snapshots. The owner can undo one change or restore the whole sheet to any earlier point; each undo or restore is itself an entry, so it can be reversed. History never changes who has access: rows of members with an account are left alone, and a removed account that restored money rows need comes back only as a placeholder.
- **Ghost members** — people on a trip without an account. An invite can target one, so when they sign up their whole expense history attaches to the new account.
- **Three split modes**: equal, integer share weights, and exact per-person amounts that must reconcile to the total to the cent. The payer need not be a participant.
- **Charges and settlements** — one-off "you owe me" lines, and recorded payments that close a balance out.
- **Budgets**: an overall trip cap plus optional per-category caps.
- **Receipt images** attached to an expense, uploaded through a validating endpoint.
- **Comment threads** on individual expenses, deliberately outside the money model.
- **Live collaboration over SSE**: every mutation fans out to the trip's other members, with presence showing who is viewing and which field they are editing.
- **Activity feed** written inside each mutation's transaction, so it can never disagree with the data.
- **Bulk import** of expenses in one all-or-nothing transaction, for CSV confirmation flows.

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

Frontends are expected on `http://localhost:3000` (Next.js) and
`http://localhost:4200` (Angular). `CORS_ORIGIN` is a comma-separated allowlist,
so both can run against this API at once.

### Scripts

| Script                        | Purpose                                                                    |
| ----------------------------- | -------------------------------------------------------------------------- |
| `npm run dev`                 | tsx watch mode                                                             |
| `npm run build` / `npm start` | compile to `dist/` and run it                                              |
| `npm run db:generate`         | generate a migration from `src/db/schema.ts`                               |
| `npm run db:migrate`          | apply migrations                                                           |
| `npm run db:seed`             | recreate the frontend's four demo trips under `maya@example.com`           |
| `npm test`                    | vitest + supertest against `DATABASE_URL_TEST` (auto-created and migrated) |
| `npm run lint`                | eslint (type-aware)                                                        |
| `npm run format`              | prettier                                                                   |

## Architecture

- `src/app.ts` — Express app factory (exported for tests); `src/index.ts` boots it.
- `src/db/schema.ts` — Drizzle schema; migrations in `drizzle/`. UUID PKs, timestamptz `created_at`/`updated_at`, snake_case.
- `src/auth/` — argon2 password hashing; DB-backed sessions (random 256-bit token, only its SHA-256 stored) in an `httpOnly` + `SameSite=Lax` cookie with a sliding 30-day expiry; `requireUser` and `requireTripMember` guards. `email-tokens.ts` holds the single-use verify (24 h) and reset (1 h) links, hashed the same way.
- `src/mail/` — transactional email through [Maileroo](https://maileroo.com)'s HTTP API: email verification, password reset, trip invites, and "added to a trip" notices. `templates.ts` escapes every user-typed value. Sends are fire-and-forget (logged on failure, never awaited by the response). Without `MAILEROO_API_KEY` outside production, messages are written to the log instead, links included; under tests they're captured in memory (`sentMail`).
- `src/routes/` — trips, members, expenses, charges, settlements, comments, invites, friends, activity; every body validated with zod (400s carry field-level errors as `{ error, fields }`).
- `src/serialize.ts` — DB rows → frontend `Trip` JSON. **Money is stored as integer cents** and converted to/from float dollars at the API boundary; the DB stores an ISO currency code (`USD`) and serves the symbol. Budgets follow the same rule.
- `src/storage.ts` — multer receipt uploads. Stored filenames are random UUIDs with the extension derived from an allowlisted mimetype (JPEG/PNG/WebP, 5 MB default). Files are served straight from `/uploads`, so **the URL is the capability** — there is no per-file authorization check, and an unguessable name is what keeps a receipt private. Good enough for receipt images; anything more sensitive would need the files behind a signed URL or an authorizing route.
- `src/realtime/` — one SSE stream per client (`registry.ts` fans events out to a trip's members, `events.ts` defines the wire types, `presence.ts` tracks who is viewing and editing, `router.ts` serves the stream). Every mutation publishes an event tagged with the originating client so that tab can drop its own echo.
- `src/activity.ts` — append-only activity log written inside each mutation's transaction, so the feed can never disagree with the data.

### Data model notes

- `trip_members` replaces the frontend's embedded `Person`; the member row id **is** `Person.id`. `user_id` is nullable — null means a **ghost member** (someone on the trip without an account).
- Invites: `POST /api/trips/:tripId/invites` returns a join code, and with `email` also emails the link (`trip_invites.email` records where, for resend). If the invite carries `claimMemberId`, the accepting user claims that ghost row, so its expense history attaches to their account.
- Expenses carry `splitMode: 'equal' | 'shares' | 'exact'` with optional per-participant `splits` (integer share weights, or exact dollars that must sum to the total — validated in `src/routes/expenses.ts`). The payer is credited the full amount and need not be a participant, mirroring the frontend's `computeBalances`.
- Friendships are mutual and immediate (befriend by email, no request/accept step); friends can be added to trips as account-linked members.
- Budgets are stored in cents like every other amount: `budget_cents` plus a `category_budgets` JSONB map. `PATCH` accepts `budget: null` to clear it; `categoryBudgets` replaces the whole map rather than merging.
- Comments denormalize their author's name and color at write time, so a thread still renders after the author leaves the trip or deletes their account. They carry no amount and never enter balance math — posting one deliberately does not bump the trip's `updatedAt`.
- Non-members receive **404** (never 403) on trip-scoped routes so trip existence doesn't leak.

## API

All routes are JSON and require the session cookie except `POST /api/auth/register|login|verify-email|resend-verification|forgot-password|reset-password`, `GET /api/invites/:code`, and `GET /api/health`.

```
POST   /api/auth/register            {email, password, displayName, next?} → 202 {email}. No
                                     session: emails a verify link (next = same-site path the
                                     link returns to, e.g. /join/<code>)
POST   /api/auth/login               {email, password}. 403 {code: 'email_unverified'} for a
                                     correct password on an unverified account
POST   /api/auth/verify-email        {token} → the user, signed in
POST   /api/auth/resend-verification {email} → 204 whether or not the account exists
POST   /api/auth/forgot-password     {email} → 204 whether or not the account exists
POST   /api/auth/reset-password      {token, password} → the user, signed in; every other
                                     session is revoked
POST   /api/auth/logout
GET    /api/auth/me

GET    /api/trips                    → Trip[] (people/expenses/charges/settlements embedded)
                                     ?view=summary → slim dashboard rows instead: trip
                                     metadata + {total, entries, myMemberId, myBalance}
POST   /api/trips                    {name, location?, startDate?, endDate?, status?,
                                      cover?, currencyCode?, budget?, categoryBudgets?,
                                      ghostMembers?: [{name, color?}],
                                      memberUserIds?: string[] (friends, added as linked members)}
GET    /api/trips/:id                one hydrated Trip; ?since=<updatedAt> returns
                                     {unchanged: true, updatedAt} when nothing changed
PATCH  /api/trips/:id                owner only. Any of name/location/startDate/endDate/
                                     status/cover/currencyCode/budget (null clears)/categoryBudgets
DELETE /api/trips/:id                owner only (403 otherwise)

POST   /api/trips/:id/members        {name, color?} → ghost member (editor+), or
                                     {userId, color?, role?} → linked friend (owner only)
PATCH  /api/trips/:id/members/:mid   owner only. {role: 'editor'|'viewer'}; 409 for the owner,
                                     400 for a ghost
DELETE /api/trips/:id/members/:mid   owner only. 409 if the owner or referenced by any
                                     expense/charge/settlement

Expenses, charges, settlements and receipts below need editor or owner (403 for viewers).

POST   /api/trips/:id/expenses       {date, description, category, paidBy, amount, participants,
                                      splitMode?, splits?}
POST   /api/trips/:id/expenses/bulk  Expense[] — one transaction, all-or-nothing (CSV import)
PATCH  /api/trips/:id/expenses/:eid  partial edit; participants/splits replaced atomically
DELETE /api/trips/:id/expenses/:eid

POST   /api/trips/:id/charges        {from, to, description, amount}
PATCH  /api/trips/:id/charges/:cid   partial edit
DELETE /api/trips/:id/charges/:cid

POST   /api/trips/:id/settlements    {from, to, date, note?, amount} — a recorded payment
PATCH  /api/trips/:id/settlements/:sid  partial edit
DELETE /api/trips/:id/settlements/:sid

GET    /api/trips/:id/expenses/:eid/comments   → Comment[], oldest first
POST   /api/trips/:id/expenses/:eid/comments   {body} (≤2000 chars)
GET    /api/trips/:id/comments/counts          → {counts: {expenseId: n}} to seed badges
DELETE /api/trips/:id/comments/:cid            author or trip owner only (403 otherwise)

POST   /api/trips/:id/receipts       multipart {file} → {url}. JPEG/PNG/WebP, 5 MB.
                                     The returned path is the only value an expense's
                                     receiptUrl will accept.

GET    /api/trips/:id/activity       → {items} for this trip, newest first (?limit=, ≤200)
POST   /api/trips/:id/presence       {clientId, viewing, editing} — heartbeat; 204

GET    /api/trips/:id/history        → {items, memberNames, hasMore}, newest first. Every member
                                     may read it. ?before=<entry id> pages back, ?limit= (≤200).
                                     Items are activity entries plus {refId, changes, revertible,
                                     restorable}.
POST   /api/trips/:id/history/:aid/revert   owner only. Undo one entry; 409 with
                                     fields.history='changed_since' if a row it touched
                                     was edited again later. → the whole Trip
POST   /api/trips/:id/history/restore       owner only. {activityId, position?: 'after'|'before'}
                                     puts the sheet back as it was right after (or before)
                                     the entry. → the whole Trip

POST   /api/trips/:id/invites        owner only. {expiresInDays?, claimMemberId?, role?, email?}
                                     → {code, expiresAt, role, email}. role defaults to viewer,
                                     or editor for a claim link. email also mails the link
POST   /api/trips/:id/invites/:code/resend  owner only. Re-mails an emailed link
GET    /api/trips/:id/invites        owner only. Live (unrevoked, unexpired) links
DELETE /api/trips/:id/invites/:code  owner only. Revokes; preview and accept then 404
GET    /api/invites/:code            public preview card: {tripName, location, startDate,
                                     endDate, status, cover, memberCount, members (first 5,
                                     names masked), invitedBy, claimName, expiresAt}.
                                     No trip id, no amounts, no emails or account ids.
POST   /api/invites/:code/accept     joins (or claims the targeted ghost); returns the Trip

GET    /api/friends                  → Friend[]
POST   /api/friends                  {email} — mutual, immediate
POST   /api/friends/lookup           {email} → {registered, user?}
DELETE /api/friends/:userId          unfriend (trip memberships untouched)

GET    /api/activity                 → {items} across every trip you belong to (?limit=, ≤100)
GET    /api/events?clientId=         SSE stream of realtime events for all your trips
GET    /api/health
```

### Realtime

`GET /api/events` is a Server-Sent Events stream, opened once per tab with a caller-generated `clientId`. Every mutation fans out to the other members of that trip as a typed event (`expense:upsert`, `charge:delete`, `comment:upsert`, `trip:snapshot`, `presence`, …; see `src/realtime/events.ts`). Events carry the `origin` client id so the tab that made the change ignores its own echo and keeps its optimistic update.

Presence is separate and deliberately ephemeral: clients POST a heartbeat to `/api/trips/:id/presence` with what they are viewing or editing, and the server broadcasts the trip's viewer list. It lives in memory and is cleared when the stream closes, so a crashed tab disappears on its own.

## Hardening

- **Rate limiting** (`src/middleware/rate-limit.ts`): per-IP limits on `POST /api/auth/login` (10 per 15 min) and `POST /api/auth/register` (5 per hour). `resend-verification` and `forgot-password` share one per-IP budget (5 per 15 min) since each puts mail in an inbox on an anonymous request, and invite emails are capped per account (30 per hour; links without an email don't count). `POST /api/friends` and `/api/friends/lookup` share a per-account budget (30 per 15 min): both necessarily confirm whether an email has an account, which is fine one lookup at a time and not fine at scraping speed, so the rate is what gets bounded. `POST /api/trips/:id/receipts` is capped per account too (60 per 15 min) — it is the only route that writes to disk, and membership alone is not a budget. All return the same `{ error }` shape as every other error. Counts are in-memory — enough for a single container; a second replica would need a shared store. Off by default under tests; `test/rate-limit.test.ts` switches enforcement on to assert the limits themselves.
- **Uploads** (`src/storage.ts`): receipts are capped at 5 MB (`MAX_RECEIPT_BYTES`) and restricted to JPEG/PNG/WebP; a rejected type or an oversized file becomes a field-level 400 rather than a 500. Stored names are random UUIDs and the static mount sends `X-Content-Type-Options: nosniff`, since the extension is trusted from the mimetype but the bytes are never inspected. Stored files are deleted when the expense is deleted, when its `receiptUrl` is replaced or cleared, and when the whole trip goes away — after the transaction commits, since an orphaned file is recoverable and a file deleted for a rolled-back transaction is not.
- **Session hygiene** (`src/auth/sessions.ts`): only the SHA-256 of a session token is stored, so a database leak yields no usable tokens. Logout and presenting a stale token both delete rows, but neither covers a tab that is simply closed, so an hourly sweep deletes everything past its expiry.
- **Presence identity** (`src/realtime/presence.ts`): viewer lists broadcast every `clientId` to every member of a trip, so a `clientId` is public within that trip and is not treated as proof of identity. A heartbeat naming a `clientId` held by another account is rejected with a 403 rather than being allowed to evict or take over that entry.
- **Graceful shutdown** (`src/index.ts`): `SIGTERM`/`SIGINT` stops accepting, ends every open SSE stream, waits for in-flight requests, then closes the pg pool — with a 10s force-exit backstop. Draining the streams is what makes this terminate at all: `server.close()` waits on open connections, and an event stream never closes on its own.
- **Request logging** (`src/middleware/logging.ts`): one structured JSON line per request via pino-http, with cookie headers redacted and `/api/health` ignored. Verbosity via `LOG_LEVEL` (default `info`); 4xx log as `warn`, 5xx as `error`.
- **Login timing** (`src/auth/passwords.ts`): an unknown email still pays for one argon2 verification against a throwaway hash, so response timing doesn't reveal which addresses have accounts. Registration is uniform for the same reason — a taken email and a malformed one both return the same 400.
- **CI** (`.github/workflows/ci.yml`): every push/PR lints, checks formatting, builds, and runs the vitest + supertest suite against a Postgres 16 service container. A parallel job builds the Dockerfile, so the image that actually ships is exercised on every change rather than at deploy time.

## Production assumptions

Cookie auth requires CORS with **exact** origins (`CORS_ORIGIN`, a comma-separated allowlist, never `*`) and `credentials: true`. In production, serve the app and API from sibling subdomains of one site — e.g. `app.example.com` + `api.example.com` — and set `COOKIE_DOMAIN=.example.com` so the `SameSite=Lax` session cookie is first-party for both. The server sets `secure` cookies when `NODE_ENV=production` and trusts one proxy hop for TLS termination.

That same-site deployment is also what defends against CSRF: `SameSite=Lax` keeps the session cookie off cross-site writes, and the exact-origin CORS policy blocks browser-driven cross-origin calls. Splitting the app and API across genuinely different sites would mean `COOKIE_SAMESITE=none`, which drops that guarantee — such a deployment needs a CSRF token or an `Origin` check added first.

If the `argon2` native install ever fails on your platform, swap `src/auth/passwords.ts` to `bcryptjs` — it is the only file that touches the hashing library.
