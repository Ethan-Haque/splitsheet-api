import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { CookieAccessInfo } from 'cookiejar'
import type { ServerEvent } from '../src/realtime/events.js'
import type { TestUser } from './helpers.js'

/**
 * Supertest cannot consume an endless stream, so realtime tests listen on an
 * ephemeral port (same app instance, so mutations made through supertest
 * agents share the in-memory realtime registries) and read the SSE stream
 * with fetch.
 */

export function baseUrl(server: Server): string {
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

/** The user's session cookie, lifted from their supertest agent's jar. */
function sessionCookie(user: TestUser): string {
  const cookie = user.agent.jar.getCookie('session', CookieAccessInfo.All)
  if (!cookie) throw new Error('User has no session cookie')
  return `session=${cookie.value}`
}

export type SseClient = {
  /** The next event matching `match` (or any event), or reject on timeout. */
  next: (match?: (e: ServerEvent) => boolean, timeoutMs?: number) => Promise<ServerEvent>
  /** Asserts silence: rejects if any event arrives within `ms`. */
  expectNone: (ms?: number) => Promise<void>
  close: () => void
}

/** Connects to /api/events as `user` and resolves once `hello` arrives. */
export async function connectSse(
  server: Server,
  user: TestUser,
  clientId: string,
): Promise<SseClient> {
  const controller = new AbortController()
  const res = await fetch(`${baseUrl(server)}/api/events?clientId=${clientId}`, {
    headers: { cookie: sessionCookie(user) },
    signal: controller.signal,
  })
  if (res.status !== 200 || !res.body) {
    throw new Error(`SSE connect failed with status ${res.status}`)
  }

  const queue: ServerEvent[] = []
  const waiters: ((e: ServerEvent) => void)[] = []
  let buffer = ''

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let sep
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data: ')) continue // comments/keepalives
            const event = JSON.parse(line.slice('data: '.length)) as ServerEvent
            const waiter = waiters.shift()
            if (waiter) waiter(event)
            else queue.push(event)
          }
        }
      }
    } catch {
      // Aborted on close(); pending waiters time out on their own.
    }
  })()

  async function nextEvent(timeoutMs = 5000): Promise<ServerEvent> {
    const queued = queue.shift()
    if (queued) return queued
    return new Promise<ServerEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter)
        if (i !== -1) waiters.splice(i, 1)
        reject(new Error(`No SSE event within ${timeoutMs}ms`))
      }, timeoutMs)
      const waiter = (event: ServerEvent) => {
        clearTimeout(timer)
        resolve(event)
      }
      waiters.push(waiter)
    })
  }

  const client: SseClient = {
    next: async (match, timeoutMs) => {
      for (;;) {
        const event = await nextEvent(timeoutMs)
        if (!match || match(event)) return event
      }
    },
    expectNone: async (ms = 300) => {
      try {
        const event = await nextEvent(ms)
        throw new Error(`Expected no SSE event, got ${JSON.stringify(event)}`)
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('No SSE event')) return
        throw err
      }
    },
    close: () => controller.abort(),
  }

  const hello = await client.next()
  if (hello.type !== 'hello' || hello.clientId !== clientId) {
    throw new Error(`Expected hello for ${clientId}, got ${JSON.stringify(hello)}`)
  }
  return client
}
