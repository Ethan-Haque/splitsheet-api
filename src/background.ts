import { logger } from './middleware/logging.js'

const pending = new Set<Promise<void>>()

/**
 * Runs `work` after the caller has already responded — for anonymous routes
 * that must answer identically whether or not an account exists, so neither
 * the body nor the latency gives it away. Failures are logged, never thrown.
 */
export function inBackground(label: string, work: () => Promise<void>): void {
  const task = work()
    .catch((err: unknown) => logger.error({ err }, label))
    .finally(() => pending.delete(task))
  pending.add(task)
}

/** Resolves once every background task started so far has finished; for tests. */
export async function settleBackgroundWork(): Promise<void> {
  while (pending.size > 0) await Promise.all(pending)
}
