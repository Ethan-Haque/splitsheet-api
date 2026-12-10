import { config } from '../config.js'
import { logger } from '../middleware/logging.js'
import type { MailContent } from './templates.js'
import { currentTransport } from './transport.js'

export { setMailTransport, sentMail, clearSentMail } from './transport.js'

/** A link into the frontend, e.g. `appLink('/join/abc')`. */
export function appLink(path: string, query?: Record<string, string | undefined>): string {
  const url = new URL(path, `${config.appUrl}/`)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, value)
  }
  return url.toString()
}

/**
 * Fire-and-forget. Callers respond without waiting, which keeps responses
 * fast and — for forgot-password and resend — keeps "an account exists" from
 * showing up as extra latency. Under test the memory transport resolves
 * synchronously, so captured mail is readable as soon as the response is.
 */
export function sendMail(
  to: { email: string; name?: string },
  content: MailContent,
  tag: string,
): void {
  void currentTransport()
    .send({ to: to.email, toName: to.name, tag, ...content })
    .catch((err: unknown) => logger.error({ err, tag }, 'Failed to send mail'))
}
