import path from 'node:path'
import 'dotenv/config'

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`Missing required environment variable ${name}`)
  return value
}

const nodeEnv = process.env.NODE_ENV ?? 'development'
const isTest = nodeEnv === 'test' || process.env.VITEST !== undefined

const SAME_SITE_VALUES = ['lax', 'strict', 'none'] as const
type SameSite = (typeof SAME_SITE_VALUES)[number]

function cookieSameSite(value: string | undefined): SameSite {
  if (value === undefined) return 'lax'
  if (!(SAME_SITE_VALUES as readonly string[]).includes(value)) {
    throw new Error(`COOKIE_SAMESITE must be one of ${SAME_SITE_VALUES.join(', ')}, got "${value}"`)
  }
  return value as SameSite
}

export const config = {
  nodeEnv,
  isProduction: nodeEnv === 'production',
  isTest,
  port: Number(process.env.PORT ?? 4000),
  // Comma-separated allowlist. Credentialed requests need exact origins, so
  // `*` won't work.
  corsOrigin: (process.env.CORS_ORIGIN ?? 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  databaseUrl: isTest
    ? required('DATABASE_URL_TEST', process.env.DATABASE_URL_TEST)
    : required('DATABASE_URL', process.env.DATABASE_URL),
  cookieDomain: process.env.COOKIE_DOMAIN,
  cookieSameSite: cookieSameSite(process.env.COOKIE_SAMESITE),
  // Where uploaded receipt images are written and served from. Relative paths
  // resolve against the process cwd; mount a volume here in production.
  uploadsDir: path.resolve(process.env.UPLOADS_DIR ?? 'uploads'),
  maxReceiptBytes: Number(process.env.MAX_RECEIPT_BYTES ?? 5 * 1024 * 1024),
  // Outside production, a missing key means mail is logged instead of sent.
  // Production refuses to start without one: nobody could verify an account.
  mailerooApiKey:
    nodeEnv === 'production'
      ? required('MAILEROO_API_KEY', process.env.MAILEROO_API_KEY)
      : process.env.MAILEROO_API_KEY,
  mailFromAddress: process.env.MAIL_FROM_ADDRESS ?? 'noreply@example.com',
  mailFromName: process.env.MAIL_FROM_NAME ?? 'Splitsheet',
  // The frontend that email links point at.
  appUrl: (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/+$/, ''),
} as const
