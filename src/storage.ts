import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import type { NextFunction, Request, Response } from 'express'
import multer from 'multer'
import { config } from './config.js'
import { ApiError } from './errors.js'
import { logger } from './middleware/logging.js'

/** Receipt images live under uploadsDir/receipts, served at /uploads/receipts. */
export const receiptsDir = path.join(config.uploadsDir, 'receipts')

// Created up front so an unwritable path fails at boot rather than on the
// first upload. A container that runs as a non-root user needs this path to
// already be writable — see the mkdir/chown in the Dockerfile.
try {
  mkdirSync(receiptsDir, { recursive: true })
} catch (err) {
  throw new Error(
    `Cannot create the receipts directory at ${receiptsDir}. ` +
      `Set UPLOADS_DIR to a writable path (or mount a volume there).`,
    { cause: err },
  )
}

/** The path segment a stored receipt is reachable at, relative to the API origin. */
export const RECEIPT_URL_PREFIX = '/uploads/receipts/'

/** Accepted image types and the extension each stored file gets. */
const EXTENSION_BY_TYPE = new Map<string, string>([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
])

const upload = multer({
  storage: multer.diskStorage({
    destination: receiptsDir,
    // Random, unguessable name: the file is served statically, so the name is
    // the only thing gating access to it.
    filename: (_req, file, cb) => {
      cb(null, `${randomUUID()}${EXTENSION_BY_TYPE.get(file.mimetype) ?? ''}`)
    },
  }),
  limits: { fileSize: config.maxReceiptBytes, files: 1 },
  // A rejected type is dropped silently (req.file stays undefined); the route
  // turns that into a 400 with a clear message.
  fileFilter: (_req, file, cb) => cb(null, EXTENSION_BY_TYPE.has(file.mimetype)),
})

/**
 * Deletes the stored file behind a receipt URL. Best-effort by design: the row
 * is already gone by the time this runs, so a missing or unreadable file must
 * not fail the request that triggered it.
 *
 * The URL reaches us from the database, but it originally came from a client
 * (expense create/patch accept it), so the filename is re-validated here rather
 * than trusted — `path.basename` plus a separator check keeps a crafted value
 * from resolving anywhere outside `receiptsDir`.
 */
export async function unlinkReceipt(url: string | null | undefined): Promise<void> {
  if (!url?.startsWith(RECEIPT_URL_PREFIX)) return
  const name = url.slice(RECEIPT_URL_PREFIX.length)
  if (name === '' || name !== path.basename(name) || name === '.' || name === '..') return

  const target = path.join(receiptsDir, name)
  if (path.dirname(target) !== receiptsDir) return

  try {
    await unlink(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    logger.warn({ err, url }, 'Failed to delete receipt file')
  }
}

/** Deletes many receipts, ignoring nulls. Used when a whole trip goes away. */
export async function unlinkReceipts(urls: (string | null)[]): Promise<void> {
  await Promise.all(urls.map((url) => unlinkReceipt(url)))
}

/**
 * multer's single-file parser wrapped so its MulterError (which the error
 * handler would otherwise turn into a 500) becomes our 400 ApiError shape.
 */
export function receiptUpload(req: Request, res: Response, next: NextFunction): void {
  upload.single('file')(req, res, (err: unknown) => {
    if (!err) return next()
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'Image is too large' : 'Upload failed'
      return next(new ApiError(400, message, { file: message }))
    }
    next(err)
  })
}
