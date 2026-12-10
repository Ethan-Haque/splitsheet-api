# Deploying the API on Coolify

The API and the frontend (`splitsheet-web`) are deployed as two Coolify
applications under **subdomains of the same parent domain** (`trip-api.ethanhaque.ca`
and `trip.ethanhaque.ca`) so the `SameSite=Lax` session cookie works across them.

Migrations run automatically on container startup (before the server starts
listening), so no pre-deploy command is needed. If a migration fails, the
container exits non-zero and Coolify keeps the previous deployment running.

## Coolify setup

1. **Database**: create a Coolify PostgreSQL resource (v16 to match local dev).
   Copy its **internal** connection URL — the app connects over the Docker
   network, so no SSL config is needed.
2. **New Application** → this Git repository, branch `main`.
3. **Build Pack**: Dockerfile (the `Dockerfile` at the repo root).
4. **Environment variables** (runtime):

   | Variable        | Value                                                                           |
   | --------------- | ------------------------------------------------------------------------------- |
   | `DATABASE_URL`  | internal Postgres URL from step 1                                               |
   | `NODE_ENV`      | `production` (enables the `Secure` cookie flag)                                 |
   | `CORS_ORIGIN`   | `https://trip.ethanhaque.ca` (exact origins, comma-separated, no trailing slash) |
   | `COOKIE_DOMAIN` | `.ethanhaque.ca`                                                                |
   | `APP_URL`       | `https://trip.ethanhaque.ca` (the frontend email links open)                    |
   | `MAILEROO_API_KEY` | Maileroo sending key (the API refuses to start in production without one)    |

   Mail goes out as `MAIL_FROM_NAME <MAIL_FROM_ADDRESS>`, defaulting to
   `Splitsheet <trip@ethanhaque.ca>`. In Maileroo, add `ethanhaque.ca` as a
   sending domain and publish the SPF/DKIM records it gives you **before**
   deploying — until then verification emails won't arrive and nobody new can
   sign up. Create the sending key under Domains → Sending Keys.

   `PORT` defaults to 4000; `COOKIE_SAMESITE` defaults to `lax` (only override
   if the frontend ever moves to a different registrable domain).

   Receipt uploads are written to `UPLOADS_DIR` (defaults to `/app/uploads`,
   which the image creates and owns) and served at `/uploads`. That default is
   **inside the container and ephemeral** — mount a persistent volume at
   `/app/uploads` so images survive redeploys, or point `UPLOADS_DIR` at your
   own mount path. `MAX_RECEIPT_BYTES` defaults to 5 MB.

   If you set `UPLOADS_DIR` to a path the `node` user cannot write, the process
   exits at startup with a message naming the directory — deliberately, so a
   broken mount fails the deploy instead of surfacing on someone's first upload.

5. **Port**: `4000`.
6. **Health check**: HTTP GET **`/api/health`** on port 4000 (it verifies DB
   connectivity, not just process liveness).
7. **Domain**: `https://trip-api.ethanhaque.ca`.

## Notes

- `trust proxy` is already enabled in the app, so `Secure` cookies work behind
  Coolify's TLS-terminating proxy.
- Redeploys are graceful: the container handles `SIGTERM` by closing the SSE
  streams, letting in-flight requests finish, and releasing the pool, so a
  rolling restart drops neither a request nor a write. It exits in well under a
  second rather than waiting out Docker's 10s kill timer.
- The image runs `node dist/index.js` from `/app`; the `drizzle/` folder is copied
  into the image because startup migrations read the SQL files from there.
- Seeding (`npm run db:seed`) is a dev-only script and is not included in the image.
