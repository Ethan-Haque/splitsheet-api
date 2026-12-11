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
 * Fire-and-forget, so responses stay fast and forgot-password/resend don't
 * leak whether an account exists through timing. In tests the memory
 * transport is synchronous, so mail is readable as soon as the response is.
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
