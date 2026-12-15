/**
 * Turns Google Cloud Vision OCR output for a receipt photo into bill lines.
 *
 * Vision returns words with boxes, not items. Its own block order often
 * keeps the names in one block and the right-aligned prices in another, so
 * this rebuilds the printed rows from the word boxes and reads each row as
 * "name … price". It's a heuristic: the app shows the result as an editable
 * draft, never as a saved expense.
 */

/** A word from Vision's `textAnnotations` (every entry after the first). */
export type VisionWord = {
  description: string
  boundingPoly?: { vertices?: { x?: number; y?: number }[] }
}

export type ScannedReceipt = {
  /** First text row at the top of the receipt, usually the merchant. */
  merchant: string | null
  lines: { name: string; amount: number }[]
  tax: number
  tip: number
  /** The receipt's own printed total, when one was found. */
  total: number | null
}

/** More than any real receipt, so a garbage scan can't flood the form. */
export const MAX_SCANNED_LINES = 60

type Placed = { text: string; x: number; cy: number; h: number }

/**
 * Places each word in a frame rotated so receipt rows run horizontally. The
 * angle is the median slope of the words' top edges, which also handles a
 * photo taken sideways or upside down: Vision orders each word's vertices
 * from its own top-left in reading direction.
 */
function placeWords(words: VisionWord[]): Placed[] {
  const boxes = words
    .map((w) => {
      const v = w.boundingPoly?.vertices ?? []
      if (v.length !== 4 || !w.description.trim()) return null
      return { text: w.description.trim(), pts: v.map((p) => ({ x: p.x ?? 0, y: p.y ?? 0 })) }
    })
    .filter((b) => b !== null)
  if (boxes.length === 0) return []

  const angles = boxes
    .map((b) => Math.atan2(b.pts[1]!.y - b.pts[0]!.y, b.pts[1]!.x - b.pts[0]!.x))
    .sort((a, b) => a - b)
  const angle = angles[Math.floor(angles.length / 2)]!
  const cos = Math.cos(-angle)
  const sin = Math.sin(-angle)

  return boxes.map((b) => {
    const r = b.pts.map((p) => ({ x: p.x * cos - p.y * sin, y: p.x * sin + p.y * cos }))
    const ys = r.map((p) => p.y)
    const top = Math.min(...ys)
    const bottom = Math.max(...ys)
    return {
      text: b.text,
      x: Math.min(...r.map((p) => p.x)),
      cy: (top + bottom) / 2,
      h: Math.max(bottom - top, 1),
    }
  })
}

/** Groups placed words into printed rows, top to bottom, each read left to right. */
export function rowsFromWords(words: VisionWord[]): string[] {
  const placed = placeWords(words).sort((a, b) => a.cy - b.cy)
  if (placed.length === 0) return []
  const heights = placed.map((p) => p.h).sort((a, b) => a - b)
  const tolerance = heights[Math.floor(heights.length / 2)]! * 0.5

  const rows: { cy: number; words: Placed[] }[] = []
  for (const word of placed) {
    let best: (typeof rows)[number] | undefined
    for (const row of rows) {
      const d = Math.abs(row.cy - word.cy)
      if (d <= tolerance && (!best || d < Math.abs(best.cy - word.cy))) best = row
    }
    if (best) {
      best.words.push(word)
      best.cy = best.words.reduce((s, w) => s + w.cy, 0) / best.words.length
    } else {
      rows.push({ cy: word.cy, words: [word] })
    }
  }
  return rows
    .sort((a, b) => a.cy - b.cy)
    .map((row) =>
      row.words
        .sort((a, b) => a.x - b.x)
        .map((w) => w.text)
        .join(' '),
    )
}

/** Vision often splits "12.99" into "12", ".", "99"; glue prices back together. */
function normalizeRow(row: string): string {
  return row
    .replace(/(\d)\s*([.,])\s*(\d{2})(?!\d)/g, '$1$2$3')
    .replace(/([$€£])\s+(\d)/g, '$1$2')
    .replace(/(\d)\s+-$/, '$1-')
    .replace(/\s+/g, ' ')
    .trim()
}

/** "name … price" with an optional sign, currency mark, and trailing tax flag. */
const PRICE_ROW =
  /^(.*?)\s*(-)?\s*[$€£]?\s*(\d{1,3}(?:,\d{3})+|\d+)[.,](\d{2})\s*(-)?(?:\s+[A-Za-z]{1,2}|\s*\*)?$/

type PricedRow = { name: string; cents: number }

function priceOf(row: string): PricedRow | null {
  const m = PRICE_ROW.exec(row)
  if (!m) return null
  const whole = Number(m[3]!.replace(/,/g, ''))
  const cents = whole * 100 + Number(m[4])
  const negative = m[2] === '-' || m[5] === '-'
  return { name: m[1]!.trim(), cents: negative ? -cents : cents }
}

const SUBTOTAL = /\bsub\s*-?\s*total\b/i
const TOTAL = /\b(total|amount\s+due|balance\s+due|to\s+pay)\b/i
const TAX_INCLUDED = /\b(incl|included|including)\b/i
const TAX = /\b(tax|taxes|gst|hst|pst|qst|vat|tva|iva|mwst)\b/i
const TIP = /\b(tip|tips|gratuity|service\s+(charge|fee)|pourboire)\b/i
const DISCOUNT = /\b(discount|coupon|promo|savings?|saved)\b/i
const PAYMENT =
  /\b(change|cash|visa|mastercard|amex|debit|credit|tender(ed)?|payment|card|auth|approval|approved|rounding|points|balance)\b/i

/** A name worth showing: it has letters, not just digits, codes, or punctuation. */
function cleanName(name: string): string {
  return name.replace(/^[^\p{L}\d]+|[^\p{L}\d)]+$/gu, '').trim()
}

/** Parses receipt rows (top to bottom) into lines, tax, tip, and total. */
export function parseReceiptRows(rows: string[]): ScannedReceipt {
  const lines: { name: string; cents: number }[] = []
  let taxCents = 0
  let tipCents = 0
  let totalCents: number | null = null
  let merchant: string | null = null

  for (const raw of rows) {
    const row = normalizeRow(raw)
    const priced = priceOf(row)
    if (!priced) {
      if (merchant === null && lines.length === 0 && /\p{L}{3,}/u.test(row)) merchant = row
      continue
    }
    const { name, cents } = priced
    const afterTotal = totalCents !== null

    if (SUBTOTAL.test(name)) continue
    if (TIP.test(name)) {
      // "18% tip 9.00" rows are the slip's suggestions, not what was left.
      if (cents > 0 && !name.includes('%')) tipCents += cents
      continue
    }
    // "Total HST" is a tax line; "Total (incl. tax)" is still the total.
    const taxTotal = TAX.test(name) && !TAX_INCLUDED.test(name)
    if (TOTAL.test(name) && !taxTotal && !DISCOUNT.test(name)) {
      // A restaurant slip prints the food total, then the tip, then a total
      // with the tip: the last total is the one the payer handed over.
      if (cents > 0) totalCents = cents
      continue
    }
    if (afterTotal) continue // payment, change, card slip
    if (TAX.test(name)) {
      if (!TAX_INCLUDED.test(name) && cents > 0) taxCents += cents
      continue
    }
    if (PAYMENT.test(name)) continue
    if (cents < 0 || DISCOUNT.test(name)) {
      // A discount prints under the item it comes off.
      const prev = lines.at(-1)
      if (prev) prev.cents = Math.max(prev.cents - Math.abs(cents), 0)
      continue
    }
    const label = cleanName(name)
    if (cents === 0 || !/\p{L}/u.test(label)) continue
    if (lines.length < MAX_SCANNED_LINES) lines.push({ name: label, cents })
  }

  return {
    merchant,
    lines: lines.filter((l) => l.cents > 0).map((l) => ({ name: l.name, amount: l.cents / 100 })),
    tax: taxCents / 100,
    tip: tipCents / 100,
    total: totalCents === null ? null : totalCents / 100,
  }
}

/** Vision `textAnnotations` (first entry is the whole text) → scanned receipt. */
export function parseVisionReceipt(textAnnotations: VisionWord[] | undefined): ScannedReceipt {
  return parseReceiptRows(rowsFromWords((textAnnotations ?? []).slice(1)))
}
