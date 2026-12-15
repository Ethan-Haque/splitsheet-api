import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { vision } from '../src/config.js'
import { app, createTripWithGhosts, joinAs, registerUser } from './helpers.js'
import request from 'supertest'

// 1×1 transparent PNG: the scan route only reads the bytes and sends them on.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/** One Vision word per token, each row 30px below the last. */
function annotations(rows: string[]) {
  const words: { description: string; boundingPoly?: unknown }[] = [
    { description: rows.join('\n') },
  ]
  rows.forEach((row, i) => {
    let x = 10
    for (const token of row.split(' ')) {
      const w = token.length * 10
      const y = 10 + i * 30
      words.push({
        description: token,
        boundingPoly: {
          vertices: [
            { x, y },
            { x: x + w, y },
            { x: x + w, y: y + 20 },
            { x, y: y + 20 },
          ],
        },
      })
      x += w + 10
    }
  })
  return words
}

const VISION_URL = 'https://vision.test/v1/images:annotate'
const realFetch = globalThis.fetch
const saved = { ...vision }
let visionCalls: { url: string; init: RequestInit }[] = []

function stubVision(response: () => Response) {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    // supertest talks to the app over real HTTP; only Vision is faked.
    if (url !== VISION_URL) return realFetch(input, init)
    visionCalls.push({ url, init: init ?? {} })
    return response()
  })
}

async function tripWithReceipt() {
  const owner = await registerUser()
  const { trip } = await createTripWithGhosts(owner)
  const up = await owner.agent
    .post(`/api/trips/${trip.id}/receipts`)
    .attach('file', TINY_PNG, { filename: 'receipt.png', contentType: 'image/png' })
  expect(up.status).toBe(201)
  return { owner, trip, url: up.body.url as string }
}

describe('receipt scanning', () => {
  beforeEach(() => {
    Object.assign(vision, { apiKey: 'test-key', monthlyCap: 900, apiUrl: VISION_URL })
    visionCalls = []
    stubVision(() =>
      Response.json({
        responses: [
          {
            textAnnotations: annotations(['Cafe Luna', 'Latte 4.50', 'Muffin 3.25', 'Total 7.75']),
          },
        ],
      }),
    )
  })
  afterEach(() => {
    Object.assign(vision, saved)
    vi.unstubAllGlobals()
  })

  it('reads an uploaded receipt into draft lines, sending the key in a header', async () => {
    const { owner, trip, url } = await tripWithReceipt()
    const res = await owner.agent.post(`/api/trips/${trip.id}/receipts/scan`).send({ url })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      merchant: 'Cafe Luna',
      lines: [
        { name: 'Latte', amount: 4.5 },
        { name: 'Muffin', amount: 3.25 },
      ],
      tax: 0,
      tip: 0,
      total: 7.75,
    })
    expect(visionCalls).toHaveLength(1)
    const headers = visionCalls[0]!.init.headers as Record<string, string>
    expect(headers['x-goog-api-key']).toBe('test-key')
    expect(visionCalls[0]!.url).not.toContain('test-key')
    const sent = JSON.parse(visionCalls[0]!.init.body as string) as {
      requests: { image: { content: string } }[]
    }
    expect(sent.requests[0].image.content).toBe(TINY_PNG.toString('base64'))
  })

  it('advertises the feature on /api/health only when a key is set', async () => {
    expect((await request(app).get('/api/health')).body.features).toEqual({ receiptScan: true })
    vision.apiKey = undefined
    expect((await request(app).get('/api/health')).body.features).toEqual({ receiptScan: false })
  })

  it('answers 503 without a key, and never calls Vision', async () => {
    vision.apiKey = undefined
    const { owner, trip, url } = await tripWithReceipt()
    const res = await owner.agent.post(`/api/trips/${trip.id}/receipts/scan`).send({ url })
    expect(res.status).toBe(503)
    expect(res.body.code).toBe('scan_unavailable')
    expect(visionCalls).toHaveLength(0)
  })

  it('rejects viewers, foreign paths, and missing files', async () => {
    const { owner, trip, url } = await tripWithReceipt()
    const { user: viewer } = await joinAs(owner, trip.id, 'viewer')
    expect(
      (await viewer.agent.post(`/api/trips/${trip.id}/receipts/scan`).send({ url })).status,
    ).toBe(403)

    const traversal = await owner.agent
      .post(`/api/trips/${trip.id}/receipts/scan`)
      .send({ url: '/uploads/receipts/../../.env' })
    expect(traversal.status).toBe(400)

    const missing = await owner.agent
      .post(`/api/trips/${trip.id}/receipts/scan`)
      .send({ url: '/uploads/receipts/nope.png' })
    expect(missing.status).toBe(404)
    expect(visionCalls).toHaveLength(0)
  })

  it('stops at the monthly cap', async () => {
    vision.monthlyCap = 2
    const { owner, trip, url } = await tripWithReceipt()
    const scan = () => owner.agent.post(`/api/trips/${trip.id}/receipts/scan`).send({ url })
    expect((await scan()).status).toBe(200)
    expect((await scan()).status).toBe(200)
    const third = await scan()
    expect(third.status).toBe(429)
    expect(third.body.code).toBe('scan_quota')
    expect(visionCalls).toHaveLength(2)
  })

  it('turns a Vision failure into a 502', async () => {
    stubVision(() => new Response('quota', { status: 403 }))
    const { owner, trip, url } = await tripWithReceipt()
    const res = await owner.agent.post(`/api/trips/${trip.id}/receipts/scan`).send({ url })
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('scan_failed')
  })
})
