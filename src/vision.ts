import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { vision } from './config.js'
import { db } from './db/index.js'
import { receiptScanUsage } from './db/schema.js'
import { ApiError } from './errors.js'
import { logger } from './middleware/logging.js'
import { parseVisionReceipt, type ScannedReceipt, type VisionWord } from './receipt-parse.js'
import { RECEIPT_URL_PREFIX, receiptsDir } from './storage.js'

const VISION_TIMEOUT_MS = 15_000

/** 'YYYY-MM' in UTC: the bucket a scan counts against. */
function currentMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7)
}

/**
 * Counts one scan against this month, or throws 429 if the month is spent.
 * A single upsert so concurrent scans can't both slip past the cap. A failed
 * Vision call still counts: Google may have billed it.
 */
export async function claimScan(): Promise<void> {
  const month = currentMonth()
  const claimed = await db
    .insert(receiptScanUsage)
    .values({ month, count: 1 })
    .onConflictDoUpdate({
      target: receiptScanUsage.month,
      set: { count: sql`${receiptScanUsage.count} + 1` },
      setWhere: sql`${receiptScanUsage.count} < ${vision.monthlyCap}`,
    })
    .returning({ count: receiptScanUsage.count })
  if (claimed.length === 0 || vision.monthlyCap <= 0) {
    throw new ApiError(429, 'Receipt scanning is paused until next month', undefined, 'scan_quota')
  }
}

/**
 * Reads a stored receipt by its URL. The URL came from a client, so the name
 * is re-checked here (as `unlinkReceipt` does) before touching the disk.
 */
async function readReceipt(url: string): Promise<Buffer> {
  const name = url.startsWith(RECEIPT_URL_PREFIX) ? url.slice(RECEIPT_URL_PREFIX.length) : ''
  const target = path.join(receiptsDir, name)
  if (!name || name !== path.basename(name) || path.dirname(target) !== receiptsDir) {
    throw new ApiError(400, 'Validation failed', { url: 'Invalid receipt' })
  }
  try {
    return await readFile(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ApiError(404, 'Receipt not found')
    }
    throw err
  }
}

type VisionResponse = {
  responses?: { textAnnotations?: VisionWord[]; error?: { message?: string } }[]
}

/** OCRs a stored receipt with Google Cloud Vision and parses it into bill lines. */
export async function scanReceipt(url: string): Promise<ScannedReceipt> {
  if (!vision.apiKey) {
    throw new ApiError(503, 'Receipt scanning isn’t set up', undefined, 'scan_unavailable')
  }
  const image = await readReceipt(url)
  await claimScan()

  let body: VisionResponse
  try {
    const res = await fetch(vision.apiUrl, {
      method: 'POST',
      // The key goes in a header so it never lands in a URL or a log line.
      headers: { 'content-type': 'application/json', 'x-goog-api-key': vision.apiKey },
      body: JSON.stringify({
        requests: [
          {
            image: { content: image.toString('base64') },
            features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
          },
        ],
      }),
      signal: AbortSignal.timeout(VISION_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`Vision answered ${res.status}`)
    body = (await res.json()) as VisionResponse
  } catch (err) {
    logger.warn({ err }, 'Vision request failed')
    throw new ApiError(502, 'Couldn’t read the receipt. Try again.', undefined, 'scan_failed')
  }
  const first = body.responses?.[0]
  if (first?.error) {
    logger.warn({ error: first.error.message }, 'Vision returned an error')
    throw new ApiError(502, 'Couldn’t read the receipt. Try again.', undefined, 'scan_failed')
  }
  return parseVisionReceipt(first?.textAnnotations)
}
