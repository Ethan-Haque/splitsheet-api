# splitsheet-api

[![CI](https://github.com/Ethan-Haque/splitsheet-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Ethan-Haque/splitsheet-api/actions/workflows/ci.yml)

The API behind **SplitSheet**, a trip expense splitter. Node.js, TypeScript, Express 5 and PostgreSQL with Drizzle ORM.

It gives the [web app](https://github.com/Ethan-Haque/splitsheet-web) real accounts, cookie sessions, shared trips with invite links, and live multi-user editing over Server-Sent Events. Balances and the settle-up plan are still computed on the client; the API stores the raw trips, members, expenses, charges and payments.

## Features

- **Shared trips** with invite links the owner can copy, email, list and revoke.
- **Roles**: viewers read and comment, editors also change money, and the owner manages settings, people, invites and history. Enforced on every route.
- **Revision history** with row-level snapshots. The owner can undo a single change or restore the whole sheet to an earlier point, and both can themselves be undone.
- **Ghost members**: people on a trip without an account. An invite can target one, so their history moves to the account when they sign up.
- **Split modes**: equal, by share weights, or exact amounts that must add up to the total.
- **Charges and settlements** for one-off debts and recorded payments.
- **Budgets**: a trip total plus optional per-category caps.
- **Receipt uploads** attached to expenses.
- **Comments** on individual expenses.
- **Live updates and presence over SSE**: who's viewing, and which field they're editing.
- **Activity feed**, written in the same transaction as the change it describes.
- **Bulk import** for CSV, all or nothing.
- **Email** through Maileroo: address verification, password reset, invites, and "you were added to a trip" notices.

## Getting started

Needs Node 20+ and Docker.

```sh
cp .env.example .env      # defaults work for local dev
npm install
docker compose up -d      # Postgres 16 on localhost:5433
npm run db:migrate
npm run db:seed           # demo login: maya@example.com / demo-password
npm run dev               # http://localhost:4000
```

The frontend is expected on `http://localhost:3000`. `CORS_ORIGIN` takes a comma-separated list if you need more than one origin.

Without `MAILEROO_API_KEY`, emails are written to the log, so you can open verify and reset links from the console.

| Script                        | What it does                                                     |
| ----------------------------- | ---------------------------------------------------------------- |
| `npm run dev`                 | run with tsx in watch mode                                       |
| `npm run build` / `npm start` | compile to `dist/` and run it                                    |
| `npm run db:generate`         | generate a migration from `src/db/schema.ts`                     |
| `npm run db:migrate`          | apply migrations                                                 |
| `npm run db:seed`             | load four demo trips under `maya@example.com`                    |
| `npm test`                    | vitest + supertest against `DATABASE_URL_TEST` (created for you) |
| `npm run lint`                | eslint (type-aware)                                              |
| `npm run format`              | prettier                                                         |

## Project layout

```
src/
  app.ts          Express app factory (tests import this); index.ts starts the server
  config.ts       env parsing
  db/             Drizzle schema and client; migrations live in drizzle/
  auth/           argon2 hashing, sessions, email verify/reset tokens, route guards
  routes/         one router per resource, bodies validated with zod
  realtime/       SSE connections, event types, presence
  mail/           Maileroo client and email templates
  serialize.ts    DB rows -> the frontend's Trip shape
  activity.ts     activity log + history snapshots
  storage.ts      receipt uploads (multer)
test/             vitest + supertest, one file per area
```

## Data model notes

- Money is stored as integer cents and sent as float dollars. Dates are `yyyy-mm-dd`. Responses match the frontend's TypeScript types.
- A trip member's row id is the frontend's `Person.id`. A null `user_id` means a ghost member.
- `splitMode` is `equal`, `shares` or `exact`. The payer gets credit for the full amount even when they aren't a participant.
- Friendships are mutual and take effect immediately, with no request step.
- Comments store the author's name and color, so threads still read fine after someone leaves. They aren't part of balances and don't bump the trip's `updatedAt`.
- Trip routes return 404 to non-members, never 403, so they don't reveal that a trip exists.
- Validation errors come back as 400 `{ error, fields }`.

## API

Everything is JSON and needs the session cookie, except the anonymous auth routes, `GET /api/invites/:code` and `GET /api/health`.

```
POST   /api/auth/register            {email, password, displayName, next?} -> 202, emails a verify link
POST   /api/auth/login               {email, password}; 403 email_unverified if not yet verified
POST   /api/auth/verify-email        {token} -> user, signed in
POST   /api/auth/resend-verification {email} -> 204 either way
POST   /api/auth/forgot-password     {email} -> 204 either way
POST   /api/auth/reset-password      {token, password} -> user, signed in; other sessions revoked
POST   /api/auth/logout
GET    /api/auth/me

GET    /api/trips                    Trip[]; ?view=summary for dashboard rows with totals/balance
POST   /api/trips                    {name, location?, startDate?, endDate?, status?, cover?,
                                      currencyCode?, budget?, categoryBudgets?,
                                      ghostMembers?: [{name, color?}], memberUserIds?: string[]}
GET    /api/trips/:id                Trip; ?since=<updatedAt> -> {unchanged: true} if nothing changed
PATCH  /api/trips/:id                owner. trip fields; budget: null clears it
DELETE /api/trips/:id                owner

POST   /api/trips/:id/members        {name, color?} ghost (editor+) or {userId, color?, role?} friend (owner)
PATCH  /api/trips/:id/members/:mid   owner. {role: 'editor'|'viewer'}
DELETE /api/trips/:id/members/:mid   owner. 409 if the member is referenced anywhere

# editor or owner
POST   /api/trips/:id/expenses       {date, description, category, paidBy, amount, participants,
                                      splitMode?, splits?}
POST   /api/trips/:id/expenses/bulk  Expense[], one transaction
PATCH  /api/trips/:id/expenses/:eid
DELETE /api/trips/:id/expenses/:eid
POST   /api/trips/:id/charges        {from, to, description, amount}
PATCH  /api/trips/:id/charges/:cid
DELETE /api/trips/:id/charges/:cid
POST   /api/trips/:id/settlements    {from, to, date, note?, amount}
PATCH  /api/trips/:id/settlements/:sid
DELETE /api/trips/:id/settlements/:sid
POST   /api/trips/:id/receipts       multipart {file} -> {url}; JPEG/PNG/WebP up to 5 MB

GET    /api/trips/:id/expenses/:eid/comments
POST   /api/trips/:id/expenses/:eid/comments   {body}, max 2000 chars
GET    /api/trips/:id/comments/counts          {counts: {expenseId: n}}
DELETE /api/trips/:id/comments/:cid            author or owner

GET    /api/trips/:id/activity       newest first, ?limit= (max 200)
POST   /api/trips/:id/presence       {clientId, viewing, editing} heartbeat

GET    /api/trips/:id/history               {items, memberNames, hasMore}; ?before=, ?limit=
POST   /api/trips/:id/history/:aid/revert   owner. 409 if a touched row changed since
POST   /api/trips/:id/history/restore       owner. {activityId, position?: 'after'|'before'}

POST   /api/trips/:id/invites               owner. {expiresInDays?, claimMemberId?, role?, email?}
POST   /api/trips/:id/invites/:code/resend  owner
GET    /api/trips/:id/invites               owner. live links
DELETE /api/trips/:id/invites/:code         owner. revoke
GET    /api/invites/:code                   public preview (no ids, amounts or emails)
POST   /api/invites/:code/accept            join, or claim the targeted ghost member

GET    /api/friends
POST   /api/friends                  {email}
POST   /api/friends/lookup           {email} -> {registered, user?}
DELETE /api/friends/:userId

GET    /api/activity                 across all your trips, ?limit= (max 100)
GET    /api/events?clientId=         SSE stream
GET    /api/health
```

Plain invite links grant viewer access by default. Links that claim a ghost member grant editor.

### Realtime

Each tab opens one `GET /api/events` stream with its own `clientId`. Every change is broadcast to the trip's other members as a typed event (`expense:upsert`, `charge:delete`, `trip:snapshot`, `presence`, ...; see `src/realtime/events.ts`). Events include the originating `clientId`, so a tab can ignore its own changes.

Presence lives only in memory. Clients send a heartbeat with what they're looking at, and their entry is dropped when the stream closes.

## Security notes

- Passwords are hashed with argon2. Session tokens are random and only their SHA-256 is stored. Cookies are `httpOnly` and `SameSite=Lax` with a sliding 30-day expiry, and expired sessions are swept every hour.
- Rate limits: login 10 per 15 min, register 5 per hour, verify-resend and forgot-password 5 per 15 min (per IP). Per account: friend add/lookup 30 per 15 min, invite emails 30 per hour, receipt uploads 60 per 15 min. Counts are in memory, which is fine for a single instance.
- Unknown emails still run an argon2 verify at login, so response time doesn't reveal which accounts exist.
- Receipts get random UUID filenames and are served with `nosniff`. The URL is the only protection, which is acceptable for receipt photos. Files are removed when their expense or trip is deleted.
- CSRF protection comes from `SameSite=Lax` plus an exact-origin CORS allowlist. Putting the app and API on different sites (`COOKIE_SAMESITE=none`) would need a CSRF token first.
- On `SIGTERM` the server closes SSE streams, finishes in-flight requests and closes the pool before exiting.

## Deploying

The `Dockerfile` builds a production image that runs migrations on startup and then starts the server. If a migration fails, the container exits and the previous deploy stays up. I run it on Coolify next to a Postgres 16 instance, but any Docker host works.

The image isn't built on the server. When CI passes on `main`, `.github/workflows/deploy.yml` builds it on GitHub's runner and pushes `ghcr.io/ethan-haque/splitsheet-api:latest` (plus a `sha-<commit>` tag). It then calls Coolify's deploy webhook, and Coolify pulls the image and restarts. In Coolify the app is a Docker Image resource with auto-deploy off. The workflow needs two repo secrets: `COOLIFY_WEBHOOK` (the app's Deploy Webhook URL) and `COOLIFY_TOKEN` (a Coolify API token with deploy permission). The GHCR package must be public, so Coolify can pull it without logging in.

Serve the API and frontend from sibling subdomains (e.g. `app.example.com` and `api.example.com`) so the session cookie works for both.

| Variable           | Value                                                            |
| ------------------ | ---------------------------------------------------------------- |
| `DATABASE_URL`     | Postgres connection string                                       |
| `NODE_ENV`         | `production` (turns on secure cookies)                           |
| `CORS_ORIGIN`      | `https://app.example.com` (exact, comma-separated)               |
| `COOKIE_DOMAIN`    | `.example.com`                                                   |
| `APP_URL`          | `https://app.example.com`, used for links in emails              |
| `MAILEROO_API_KEY` | required in production                                           |
| `MAIL_FROM_*`      | sender address and name; the domain must be verified in Maileroo |

- Health check: `GET /api/health` on port 4000 (it also checks the database).
- Uploads go to `/app/uploads` inside the container. Mount a volume there or they'll be lost on redeploy.
- The app trusts one proxy hop, so it works behind a TLS-terminating proxy.

## License

MIT
