import { describe, expect, it } from 'vitest'
import {
  parseReceiptRows,
  parseVisionReceipt,
  rowsFromWords,
  type VisionWord,
} from '../src/receipt-parse.js'

/**
 * Lays receipt rows out as Vision words: each row's words run left to right,
 * and its last word (the price) sits right-aligned in a far column, the way
 * printed receipts look. `angle` (degrees) tilts the whole photo.
 */
function photo(rows: string[], angle = 0): VisionWord[] {
  const rad = (angle * Math.PI) / 180
  const turn = (x: number, y: number) => ({
    x: Math.round(x * Math.cos(rad) - y * Math.sin(rad)),
    y: Math.round(x * Math.sin(rad) + y * Math.cos(rad)),
  })
  const words: VisionWord[] = [{ description: rows.join('\n') }]
  rows.forEach((row, i) => {
    const tokens = row.split(' ')
    const top = 100 + i * 32
    let x = 40
    tokens.forEach((token, j) => {
      const right = j === tokens.length - 1 && tokens.length > 1
      const width = token.length * 12
      const left = right ? 600 - width : x
      x += width + 12
      words.push({
        description: token,
        boundingPoly: {
          vertices: [
            turn(left, top),
            turn(left + width, top),
            turn(left + width, top + 22),
            turn(left, top + 22),
          ],
        },
      })
    })
  })
  // Vision lists words block by block, not row by row.
  return [words[0]!, ...words.slice(1).reverse()]
}

const RESTAURANT = [
  'The Blue Door Bistro',
  '123 Main St, Vancouver',
  'Margherita Pizza 18.50',
  '2 x Caesar Salad 24.00',
  'Sparkling Water 4.25',
  'Subtotal 46.75',
  'GST 5% 2.34',
  'Total 49.09',
  '18% tip 8.84',
  'Tip 9.00',
  'Total 58.09',
  'VISA 58.09',
]

describe('receipt parsing', () => {
  it('reads a restaurant slip: lines, tax, the tip left, and the final total', () => {
    expect(parseVisionReceipt(photo(RESTAURANT))).toEqual({
      merchant: 'The Blue Door Bistro',
      lines: [
        { name: 'Margherita Pizza', amount: 18.5 },
        { name: '2 x Caesar Salad', amount: 24 },
        { name: 'Sparkling Water', amount: 4.25 },
      ],
      tax: 2.34,
      tip: 9,
      total: 58.09,
    })
  })

  it('rebuilds rows whatever order Vision lists the words in, and through a tilt', () => {
    const rows = ['Coffee 3.50', 'Bagel 2.75', 'Total 6.25']
    expect(rowsFromWords(photo(rows).slice(1))).toEqual(rows)
    expect(rowsFromWords(photo(rows, 3).slice(1))).toEqual(rows)
    // A photo taken sideways.
    expect(rowsFromWords(photo(rows, 90).slice(1))).toEqual(rows)
  })

  it('handles tax codes, discounts, split prices, and the payment block of a grocery receipt', () => {
    const scanned = parseReceiptRows([
      'FRESH MART #42',
      'BANANAS 1.29 A',
      'OAT MILK 5.99 *',
      'COUPON OAT MILK 1.00-',
      'CHEESE 7 . 49 T',
      'HST 13% 0.97',
      'TOTAL 14.74',
      'DEBIT 14.74',
      'CHANGE 0.00',
    ])
    expect(scanned.lines).toEqual([
      { name: 'BANANAS', amount: 1.29 },
      { name: 'OAT MILK', amount: 4.99 },
      { name: 'CHEESE', amount: 7.49 },
    ])
    expect(scanned.tax).toBe(0.97)
    expect(scanned.total).toBe(14.74)
  })

  it('adds up Canadian GST and PST, skips VAT already inside the prices', () => {
    expect(parseReceiptRows(['Burger 15.00', 'GST 0.75', 'PST 1.05', 'Total 16.80']).tax).toBe(1.8)
    expect(parseReceiptRows(['Croissant 3.20', 'VAT incl 20% 0.53', 'Total 3.20']).tax).toBe(0)
    expect(parseReceiptRows(['Wine 40.00', 'Total HST 5.20', 'Total 45.20'])).toMatchObject({
      tax: 5.2,
      total: 45.2,
    })
  })

  it('reports the printed total even when the lines disagree with it', () => {
    const scanned = parseReceiptRows(['Noodles 12.00', 'Dumplings 8.00', 'Total 22.00'])
    expect(scanned.lines.reduce((s, l) => s + l.amount, 0)).toBe(20)
    expect(scanned.total).toBe(22)
  })

  it('ignores rows with no price, codes, thousands separators aside', () => {
    expect(
      parseReceiptRows([
        'Tel 604.555.1234',
        '12/05/2026 14:32',
        '0042 1.00',
        'Hotel night 1,250.00',
        'Total 1,250.00',
      ]),
    ).toMatchObject({ lines: [{ name: 'Hotel night', amount: 1250 }], total: 1250 })
  })

  it('returns an empty draft for a photo with no text', () => {
    expect(parseVisionReceipt(undefined)).toEqual({
      merchant: null,
      lines: [],
      tax: 0,
      tip: 0,
      total: null,
    })
  })
})
