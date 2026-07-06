import 'dotenv/config'

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`Missing required environment variable ${name}`)
  return value
}

const nodeEnv = process.env.NODE_ENV ?? 'development'
const isTest = nodeEnv === 'test' || process.env.VITEST !== undefined

export const config = {
  nodeEnv,
  isProduction: nodeEnv === 'production',
  port: Number(process.env.PORT ?? 4000),
  corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:3000',
  databaseUrl: isTest
    ? required('DATABASE_URL_TEST', process.env.DATABASE_URL_TEST)
    : required('DATABASE_URL', process.env.DATABASE_URL),
  cookieDomain: process.env.COOKIE_DOMAIN,
} as const
