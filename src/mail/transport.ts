import { config } from '../config.js'
import { logger } from '../middleware/logging.js'

export type MailMessage = {
  to: string
  toName?: string | undefined
  subject: string
  html: string
  plain: string
  /** Maileroo tag, so sends can be filtered by kind in its dashboard. */
  tag: string
}

export type MailTransport = {
  send(message: MailMessage): Promise<void>
}

const MAILEROO_URL = 'https://smtp.maileroo.com/api/v2/emails'
/** A send is fire-and-forget, but a stuck socket must still give up eventually. */
const REQUEST_TIMEOUT_MS = 15_000
/** Retry-After is honoured up to this; anything longer isn't worth holding a request for. */
const MAX_RETRY_WAIT_MS = 30_000

function retryAfterMs(res: Response): number {
  const seconds = Number(res.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, MAX_RETRY_WAIT_MS)
    : 2000
}

export function mailerooTransport(apiKey: string): MailTransport {
  const post = (message: MailMessage) =>
    fetch(MAILEROO_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
      body: JSON.stringify({
        from: { address: config.mailFromAddress, display_name: config.mailFromName },
        to: [{ address: message.to, ...(message.toName ? { display_name: message.toName } : {}) }],
        subject: message.subject,
        html: message.html,
        plain: message.plain,
        tags: { type: message.tag },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

  return {
    async send(message) {
      let res = await post(message)
      // 429 and 503 are Maileroo saying "not right now", not "never": one
      // retry covers a blip without turning into a retry storm.
      if (res.status === 429 || res.status === 503) {
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs(res)))
        res = await post(message)
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        throw new Error(`Maileroo responded ${res.status}: ${body.slice(0, 500)}`)
      }
    },
  }
}

/** Development stand-in: the plain body carries every link, so the log is enough to click through. */
export const logTransport: MailTransport = {
  send(message) {
    logger.info(
      { to: message.to, subject: message.subject, tag: message.tag },
      `Mail (not sent, no MAILEROO_API_KEY):\n${message.plain}`,
    )
    return Promise.resolve()
  },
}

/** Captured messages, for tests to read tokens and links back out of. */
export const sentMail: MailMessage[] = []

export function clearSentMail(): void {
  sentMail.length = 0
}

export const memoryTransport: MailTransport = {
  send(message) {
    sentMail.push(message)
    return Promise.resolve()
  },
}

let transport: MailTransport = config.isTest
  ? memoryTransport
  : config.mailerooApiKey
    ? mailerooTransport(config.mailerooApiKey)
    : logTransport

export function setMailTransport(next: MailTransport): void {
  transport = next
}

export function currentTransport(): MailTransport {
  return transport
}
