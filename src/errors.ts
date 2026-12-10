import type { ErrorRequestHandler } from 'express'
import { ZodError } from 'zod'
import { logger } from './middleware/logging.js'

/** Operational error with an HTTP status and optional field-level details. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields?: Record<string, string>,
    /** Machine-readable reason, for clients that branch on more than the status. */
    readonly code?: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export function notFound(): ApiError {
  return new ApiError(404, 'Not found')
}

export function validationError(fields: Record<string, string>): ApiError {
  return new ApiError(400, 'Validation failed', fields)
}

/** True if the error (or any of its causes) is a Postgres unique violation. */
export function isUniqueViolation(err: unknown): boolean {
  for (let e = err; e instanceof Error; e = e.cause) {
    if ((e as { code?: string }).code === '23505') return true
    if (!(e.cause instanceof Error)) break
  }
  return false
}

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({
      error: err.message,
      ...(err.fields ? { fields: err.fields } : {}),
      ...(err.code ? { code: err.code } : {}),
    })
    return
  }
  if (err instanceof ZodError) {
    const fields: Record<string, string> = {}
    for (const issue of err.issues) {
      const path = issue.path.join('.') || '_'
      fields[path] ??= issue.message
    }
    res.status(400).json({ error: 'Validation failed', fields })
    return
  }
  // Malformed JSON body from express.json()
  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({ error: 'Invalid JSON body' })
    return
  }
  // Unexpected: log the whole error against the request that caused it. The
  // response stays opaque so internals never reach the client.
  ;(req.log ?? logger).error({ err }, 'Unhandled error')
  res.status(500).json({ error: 'Internal server error' })
}
