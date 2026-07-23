# Deploying the API on Coolify

The API and the frontend (`splitsheet-web`) are deployed as two Coolify
applications under **subdomains of the same parent domain** (e.g. `api.example.com`
and `app.example.com`) so the `SameSite=Lax` session cookie works across them.

Migrations run automatically on container startup (before the server starts
listening), so no pre-deploy command is needed. If a migration fails, the
container exits non-zero and Coolify keeps the previous deployment running.

## Coolify setup

1. **Database**: create a Coolify PostgreSQL resource (v16 to match local dev).
   Copy its **internal** connection URL — the app connects over the Docker
   network, so no SSL config is needed.
2. **New Application** → this Git repository, branch to deploy.
3. **Build Pack**: Dockerfile (the `Dockerfile` at the repo root).
4. **Environment variables** (runtime):

   | Variable        | Value                                                         |
   | --------------- | ------------------------------------------------------------- |
   | `DATABASE_URL`  | internal Postgres URL from step 1                             |
   | `NODE_ENV`      | `production` (enables the `Secure` cookie flag)               |
   | `CORS_ORIGIN`   | `https://app.<your-domain>` (exact origin, no trailing slash) |
   | `COOKIE_DOMAIN` | `.<your-domain>`                                              |

   `PORT` defaults to 4000; `COOKIE_SAMESITE` defaults to `lax` (only override
   if the frontend ever moves to a different registrable domain).

   Receipt uploads are written to `UPLOADS_DIR` (defaults to `uploads/` under
   the app dir) and served at `/uploads`. Mount a **persistent volume** there so
   images survive redeploys; set `UPLOADS_DIR` to the mount path and optionally
   `MAX_RECEIPT_BYTES` (defaults to 5 MB).

5. **Port**: `4000`.
6. **Health check**: HTTP GET **`/api/health`** on port 4000 (it verifies DB
   connectivity, not just process liveness).
7. **Domain**: `https://api.<your-domain>`.

## Notes

- `trust proxy` is already enabled in the app, so `Secure` cookies work behind
  Coolify's TLS-terminating proxy.
- The image runs `node dist/index.js` from `/app`; the `drizzle/` folder is copied
  into the image because startup migrations read the SQL files from there.
- Seeding (`npm run db:seed`) is a dev-only script and is not included in the image.
