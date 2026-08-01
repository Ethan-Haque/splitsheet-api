import cookieParser from 'cookie-parser'
import cors from 'cors'
import express from 'express'
import { config } from './config.js'
import { errorHandler } from './errors.js'
import { httpLogger } from './middleware/logging.js'
import { requireUser } from './auth/middleware.js'
import { authRouter } from './auth/routes.js'
import { activityRouter } from './routes/activity.js'
import { friendsRouter } from './routes/friends.js'
import { healthRouter } from './routes/health.js'
import { invitesRouter } from './routes/invites.js'
import { tripsRouter } from './routes/trips.js'
import { eventsRouter } from './realtime/router.js'

export function buildApp(): express.Express {
  const app = express()

  app.disable('x-powered-by')
  // Secure cookies must survive a TLS-terminating proxy in production.
  app.set('trust proxy', 1)

  // First so every request is logged, CORS preflights and 4xx included.
  app.use(httpLogger)

  // Exact origins + credentials: the session cookie crosses origins in dev
  // (frontends on :3000 and :4200, API on :4000), which `origin: '*'` cannot
  // support. `cors` matches the request origin against the allowlist and
  // echoes back the one that matched.
  app.use(cors({ origin: config.corsOrigin, credentials: true }))
  app.use(express.json())
  app.use(cookieParser())

  app.use('/api/health', healthRouter)
  app.use('/api/auth', authRouter)
  // The SSE stream carrying realtime events for all the user's trips.
  app.use('/api/events', requireUser, eventsRouter)
  app.use('/api/trips', requireUser, tripsRouter)
  // Invites carry their own auth: the preview route is public so an invite
  // link can show the trip name before the recipient signs in.
  app.use('/api/invites', invitesRouter)
  app.use('/api/friends', requireUser, friendsRouter)
  app.use('/api/activity', requireUser, activityRouter)

  // Receipt images. Filenames are random UUIDs, so the URL is the access
  // token; immutable + long cache since a given file never changes.
  app.use(
    '/uploads',
    express.static(config.uploadsDir, {
      index: false,
      immutable: true,
      maxAge: '1y',
      // The extension comes from an allowlisted mimetype, but the bytes are
      // never inspected — so pin the declared type and stop browsers from
      // sniffing a .png full of markup into something executable.
      setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
    }),
  )

  app.use(errorHandler)
  return app
}
