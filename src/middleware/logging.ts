import { pinoHttp } from 'pino-http'
import { config } from '../config.js'

/** One structured JSON line per request; quiet under tests. */
export const httpLogger = pinoHttp({
  enabled: !config.isTest,
  level: process.env.LOG_LEVEL ?? 'info',
  // Session cookies must never end up in log storage.
  redact: ['req.headers.cookie', 'res.headers["set-cookie"]'],
  autoLogging: {
    ignore: (req) => req.url === '/api/health',
  },
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return 'error'
    if (res.statusCode >= 400) return 'warn'
    return 'info'
  },
})
