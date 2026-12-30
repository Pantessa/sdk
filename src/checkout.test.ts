import { readFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { CHECKOUT_PAID_EVENT, CheckoutError, createCheckout, describeReceived, expressWebhookHandler, isPaidEvent, nextWebhookHandler, paidInShares, samplePaidEvent, sampleSharesPaidEvent, sharesReceived, sharesValueUsd, signWebhookPayload, usdcReceived, verifyWebhook, type CheckoutEvent, type CheckoutOrder, type CheckoutPaidEvent, type CheckoutStore } from './checkout.js'

const KEY = `yf_${'ab'.repeat(32)}`
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('createCheckout', () => {
  it('refuses anything that is not a secret key', () => {
    expect(() => createCheckout({ apiKey: 'yfe_public' })).toThrow(CheckoutError)
    expect(() => createCheckout({ apiKey: '' })).toThrow(/yf_/)
  })

  it('creates an order with the key as a Bearer and sends no receiving address', async () => {
    const fetchMock = vi.fn(async () => reply(201, { id: 'co_abc', url: 'https://www.pantessa.com/pay/co_abc', amountUsdc: '139.47', expiresAt: '2026-12-18T12:15:00.000Z', status: 'open', livemode: true }))
    const checkout = createCheckout({ apiKey: KEY, fetch: fetchMock as unknown as typeof fetch })
    const order = await checkout.orders.create({ amount: '120.00', currency: 'EUR', reference: 'booking-481', metadata: { kind: 'stay' }, successUrl: 'https://shop.example/thanks' })
    expect(order.url).toBe('https://www.pantessa.com/pay/co_abc')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://www.pantessa.com/api/checkout/orders')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`)
    const sent = JSON.parse(init.body as string)
    expect(sent).toEqual({ amount: '120.00', currency: 'EUR', reference: 'booking-481', metadata: { kind: 'stay' }, successUrl: 'https://shop.example/thanks' })
    expect(JSON.stringify(sent)).not.toMatch(/payTo|payout/i)
  })

  it('retrieves and lists against a custom base, with the query spelled out', async () => {
    const fetchMock = vi.fn(async (url: string) => (url.includes('?') ? reply(200, { orders: [{ id: 'co_1' }, { id: 'co_2' }] }) : reply(200, { id: 'co_1', status: 'paid' })))
    const checkout = createCheckout({ apiKey: KEY, baseUrl: 'http://localhost:3000/', fetch: fetchMock as unknown as typeof fetch })
    expect((await checkout.orders.retrieve('co_1')).status).toBe('paid')
    const list = await checkout.orders.list({ status: 'paid', since: new Date('2026-12-01T00:00:00Z'), limit: 50 })
    expect(list.map((o) => o.id)).toEqual(['co_1', 'co_2'])
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:3000/api/checkout/orders/co_1')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://localhost:3000/api/checkout/orders?status=paid&since=2026-12-01T00%3A00%3A00.000Z&limit=50')
  })

  it('turns every failure into a typed CheckoutError with the server\'s words', async () => {
    const failing = (status: number, body: unknown) => createCheckout({ apiKey: KEY, fetch: (async () => reply(status, body)) as unknown as typeof fetch })
    await expect(failing(401, { error: 'Send your secret API key' }).orders.retrieve('co_1')).rejects.toMatchObject({ code: 'auth', status: 401, message: 'Send your secret API key' })
    await expect(failing(400, { error: 'currency must be "USD" or "EUR".' }).orders.create({ amount: 1, currency: 'USD', successUrl: 'https://a.example' })).rejects.toMatchObject({ code: 'invalid' })
    await expect(failing(404, { error: 'No such order.' }).orders.retrieve('co_x')).rejects.toMatchObject({ code: 'not_found' })
    await expect(failing(429, {}).orders.list()).rejects.toMatchObject({ code: 'rate_limited' })
    await expect(failing(503, { error: 'not switched on' }).orders.list()).rejects.toMatchObject({ code: 'unavailable' })
    const down = createCheckout({ apiKey: KEY, fetch: (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch })
    await expect(down.orders.list()).rejects.toMatchObject({ code: 'network' })
  })
})

describe('verifyWebhook', () => {
  const secret = 'whsec_test'
  const body = JSON.stringify({ id: 'evt_co_abc', type: CHECKOUT_PAID_EVENT, created: '2026-12-18T12:00:00.000Z', data: { id: 'co_abc', reference: 'booking-481', metadata: null, amountUsdc: '139.47', payer: '0xabc', txHash: '0xdef', paidAt: '2026-12-18T12:00:00.000Z', livemode: true } })
  const t = 1_800_000_000

  it('signs exactly as the server does: HMAC-SHA256 over "<t>.<body>"', async () => {
    expect(await signWebhookPayload(body, secret, t)).toBe(`t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`)
  })

  it('reads a genuine delivery', async () => {
    const event = await verifyWebhook(body, await signWebhookPayload(body, secret, t), secret, { now: t + 10 })
    expect(event.type).toBe('checkout.order.paid')
    expect(isPaidEvent(event)).toBe(true)
    if (!isPaidEvent(event)) throw new Error('narrowing')
    const ref: string | null = event.data.reference
    expect(ref).toBe('booking-481')
    // Code written for 1.2.0 (narrowing on the type string) still compiles and reads the same field.
    const again = await verifyWebhook(body, await signWebhookPayload(body, secret, t), secret, { now: t })
    if (again.type === 'checkout.order.paid') {
      const r2: string | null = again.data.reference
      expect(r2).toBe('booking-481')
    }
  })

  it('returns an event type it does not know, verified, instead of throwing', async () => {
    const future = JSON.stringify({ id: 'evt_x1', type: 'checkout.something.new', created: '2027-01-01T00:00:00.000Z', data: { anything: 1 } })
    const event = await verifyWebhook(future, await signWebhookPayload(future, secret, t), secret, { now: t })
    expect(event.type).toBe('checkout.something.new')
    expect(isPaidEvent(event)).toBe(false)
    const bare = JSON.stringify({ id: 'evt_x2', type: 'checkout.ping' })
    const bareEvent = await verifyWebhook(bare, await signWebhookPayload(bare, secret, t), secret, { now: t })
    expect(bareEvent.id).toBe('evt_x2')
    expect(bareEvent.data).toEqual({})
    // A forged unknown event is still refused: knowing the type changes nothing about the signature check.
    await expect(verifyWebhook(future, await signWebhookPayload(future, 'whsec_other', t), secret, { now: t })).rejects.toMatchObject({ code: 'signature' })
  })

  it('reads a paid order received as shares: paidWith and received ride along', async () => {
    const shares = JSON.stringify({ id: 'evt_co_s', type: CHECKOUT_PAID_EVENT, created: '2026-12-20T10:00:00.000Z', data: { id: 'co_s', reference: null, metadata: null, amountUsdc: '50.00', paidWith: 'stock', received: [{ symbol: 'AAPL', token: '0xabc', decimals: 18, amountAtomic: '1', amount: '0.2', chain: 'Robinhood Chain', chainId: 4663, txHash: '0x1', priceUsd: 250, valueUsd: 50 }], payer: '0xabc', txHash: '0x1', paidAt: '2026-12-20T10:00:00.000Z', livemode: true } })
    const event = await verifyWebhook(shares, await signWebhookPayload(shares, secret, t), secret, { now: t })
    if (!isPaidEvent(event)) throw new Error('not paid')
    expect(event.data.paidWith).toBe('stock')
    expect(event.data.received?.[0]?.symbol).toBe('AAPL')
  })

  it('refuses a body that is not a string (a parsed object has lost its exact bytes)', async () => {
    await expect(verifyWebhook({ id: 'x' } as unknown as string, await signWebhookPayload('{}', secret, t), secret, { now: t })).rejects.toMatchObject({ code: 'signature' })
  })

  it('refuses a wrong secret, a changed body, an old delivery, and a missing or malformed header', async () => {
    const sig = await signWebhookPayload(body, secret, t)
    const refused = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: 'signature' })
    await refused(verifyWebhook(body, sig, 'whsec_other', { now: t }))
    await refused(verifyWebhook(body.replace('139.47', '1.00'), sig, secret, { now: t }))
    await refused(verifyWebhook(body, sig, secret, { now: t + 301 }))
    await refused(verifyWebhook(body, sig.replace(`t=${t}`, `t=${t + 5}`), secret, { now: t }))
    await refused(verifyWebhook(body, null, secret, { now: t }))
    await refused(verifyWebhook(body, 'sha256=abc', secret, { now: t }))
    await refused(verifyWebhook(body, sig, '', { now: t }))
    await refused(verifyWebhook('not json', await signWebhookPayload('not json', secret, t), secret, { now: t }))
  })
})

describe('nextWebhookHandler', () => {
  const secret = 'whsec_next'
  const body = JSON.stringify({ id: 'evt_co_n', type: CHECKOUT_PAID_EVENT, created: '2026-12-18T12:00:00.000Z', data: { id: 'co_n', reference: 'r-1', metadata: null, amountUsdc: '10.00', payer: '0xa', txHash: '0xb', paidAt: '2026-12-18T12:00:00.000Z', livemode: true } })
  const post = async (raw: string, sig: string | null) => new Request('https://shop.example/api/pantessa/webhook', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', ...(sig ? { 'x-pantessa-signature': sig } : {}) } })
  const now = () => Math.floor(Date.now() / 1000)

  it('verifies the raw body and hands the event over once', async () => {
    const seen: CheckoutEvent[] = []
    const POST = nextWebhookHandler({ secret, onEvent: (e) => void seen.push(e) })
    const res = await POST(await post(body, await signWebhookPayload(body, secret, now())))
    expect(res.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(isPaidEvent(seen[0]!) && seen[0].data.reference).toBe('r-1')
  })

  it('answers 400 to a forged or unsigned delivery and never calls onEvent', async () => {
    const onEvent = vi.fn()
    const POST = nextWebhookHandler({ secret, onEvent })
    expect((await POST(await post(body, await signWebhookPayload(body, 'whsec_other', now())))).status).toBe(400)
    expect((await POST(await post(body, null))).status).toBe(400)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('answers 500 when the secret is unset or the handler throws, so Pantessa delivers again', async () => {
    expect((await nextWebhookHandler({ secret: undefined, onEvent: () => {} })(await post(body, 'x'))).status).toBe(500)
    const POST = nextWebhookHandler({ secret, onEvent: () => { throw new Error('db down') } })
    expect((await POST(await post(body, await signWebhookPayload(body, secret, now())))).status).toBe(500)
  })

  it('answers 200 to an event type it does not know', async () => {
    const future = JSON.stringify({ id: 'evt_f', type: 'checkout.something.new', data: {} })
    const POST = nextWebhookHandler({ secret, onEvent: () => {} })
    expect((await POST(await post(future, await signWebhookPayload(future, secret, now())))).status).toBe(200)
  })
})

describe('expressWebhookHandler', () => {
  const secret = 'whsec_express'
  const body = JSON.stringify({ id: 'evt_co_e', type: CHECKOUT_PAID_EVENT, created: '2026-12-18T12:00:00.000Z', data: { id: 'co_e', reference: 'r-2', metadata: null, amountUsdc: '10.00', payer: '0xa', txHash: '0xb', paidAt: '2026-12-18T12:00:00.000Z', livemode: true } })
  const now = () => Math.floor(Date.now() / 1000)
  const res = () => {
    const out: { status?: number; body?: unknown } = {}
    return { out, res: { status: (code: number) => ((out.status = code), { json: (b: unknown) => (out.body = b) }) } }
  }
  /** A request as Express hands it over: a readable stream with headers, and `body` as the parser before it left it. */
  const req = (raw: string, sig: string, opts: { body?: unknown; consumed?: boolean } = {}) => {
    const r = Readable.from(opts.consumed ? [] : [Buffer.from(raw)]) as Readable & { headers: Record<string, string>; body?: unknown }
    r.headers = { 'content-type': 'application/json', 'x-pantessa-signature': sig }
    if ('body' in opts) r.body = opts.body
    return r
  }

  it('verifies a Buffer from express.raw()', async () => {
    const seen: CheckoutEvent[] = []
    const { out, res: r } = res()
    await expressWebhookHandler({ secret, onEvent: (e) => void seen.push(e) })(req(body, await signWebhookPayload(body, secret, now()), { body: Buffer.from(body), consumed: true }), r)
    expect(out.status).toBe(200)
    expect(isPaidEvent(seen[0]!) && seen[0].data.reference).toBe('r-2')
  })

  it('reads the stream itself when no parser ran', async () => {
    const { out, res: r } = res()
    const onEvent = vi.fn()
    await expressWebhookHandler({ secret, onEvent })(req(body, await signWebhookPayload(body, secret, now())), r)
    expect(out.status).toBe(200)
    expect(onEvent).toHaveBeenCalledOnce()
  })

  it('refuses a body express.json() already parsed, and says how to mount the route', async () => {
    const { out, res: r } = res()
    const onEvent = vi.fn()
    await expressWebhookHandler({ secret, onEvent })(req(body, await signWebhookPayload(body, secret, now()), { body: JSON.parse(body), consumed: true }), r)
    expect(out.status).toBe(500)
    expect(JSON.stringify(out.body)).toMatch(/express\.raw/)
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('answers 400 to a forged delivery and 500 when the handler throws', async () => {
    const a = res()
    await expressWebhookHandler({ secret, onEvent: () => {} })(req(body, await signWebhookPayload(body, 'whsec_other', now()), { body: Buffer.from(body), consumed: true }), a.res)
    expect(a.out.status).toBe(400)
    const b = res()
    await expressWebhookHandler({ secret, onEvent: () => { throw new Error('db down') } })(req(body, await signWebhookPayload(body, secret, now()), { body: Buffer.from(body), consumed: true }), b.res)
    expect(b.out.status).toBe(500)
  })
})

describe('description on an order', () => {
  it('is sent when given, as plain text', async () => {
    const fetchMock = vi.fn(async () => reply(201, { id: 'co_d', url: 'https://www.pantessa.com/pay/co_d', amountUsdc: '10.00', expiresAt: '2026-12-18T12:15:00.000Z', status: 'open', livemode: true }))
    await createCheckout({ apiKey: KEY, fetch: fetchMock as unknown as typeof fetch }).orders.create({ amount: 10, currency: 'USD', description: '4 nights in Ericeira', successUrl: 'https://shop.example/thanks' })
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string).description).toBe('4 nights in Ericeira')
  })
})

describe('onPaid: verified is not paid', () => {
  const secret = 'whsec_onpaid'
  const now = () => Math.floor(Date.now() / 1000)
  const paid = JSON.stringify({ id: 'evt_co_p', type: CHECKOUT_PAID_EVENT, created: '2026-12-21T12:00:00.000Z', data: { id: 'co_p', reference: 'r-p', metadata: null, amountUsdc: '10.00', payer: '0xa', txHash: '0xb', paidAt: '2026-12-21T12:00:00.000Z', livemode: true } })
  const test = JSON.stringify({ id: 'evt_test_1', type: 'checkout.test', created: '2026-12-21T12:00:00.000Z', data: { id: 'co_t' } })
  const nextReq = async (raw: string, sig: string) => new Request('https://shop.example/hook', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-pantessa-signature': sig } })
  const expressReq = (raw: string, sig: string) => {
    const r = Readable.from([]) as Readable & { headers: Record<string, string>; body?: unknown }
    r.headers = { 'content-type': 'application/json', 'x-pantessa-signature': sig }
    r.body = Buffer.from(raw)
    return r
  }
  const expressRes = () => {
    const out: { status?: number } = {}
    return { out, res: { status: (code: number) => ((out.status = code), { json: () => undefined }) } }
  }

  it('Next: a paid event reaches onPaid, narrowed', async () => {
    const refs: (string | null)[] = []
    const POST = nextWebhookHandler({ secret, onPaid: (e) => void refs.push(e.data.reference) })
    expect((await POST(await nextReq(paid, await signWebhookPayload(paid, secret, now())))).status).toBe(200)
    expect(refs).toEqual(['r-p'])
  })

  it('Next: a checkout.test event answers 200 and does not reach onPaid', async () => {
    const onPaid = vi.fn()
    const POST = nextWebhookHandler({ secret, onPaid })
    expect((await POST(await nextReq(test, await signWebhookPayload(test, secret, now())))).status).toBe(200)
    expect(onPaid).not.toHaveBeenCalled()
  })

  it('Next: a bad signature answers 400 and reaches neither callback', async () => {
    const onPaid = vi.fn()
    const onEvent = vi.fn()
    const POST = nextWebhookHandler({ secret, onPaid, onEvent })
    expect((await POST(await nextReq(paid, await signWebhookPayload(paid, 'whsec_other', now())))).status).toBe(400)
    expect((await POST(await nextReq(test, 't=1,v1=00'))).status).toBe(400)
    expect(onPaid).not.toHaveBeenCalled()
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('both given: onPaid gets the paid event, onEvent gets only the rest', async () => {
    const onPaid = vi.fn()
    const onEvent = vi.fn()
    const POST = nextWebhookHandler({ secret, onPaid, onEvent })
    await POST(await nextReq(paid, await signWebhookPayload(paid, secret, now())))
    await POST(await nextReq(test, await signWebhookPayload(test, secret, now())))
    expect(onPaid).toHaveBeenCalledOnce()
    expect(onEvent).toHaveBeenCalledOnce()
    expect(onEvent.mock.calls[0]?.[0]?.type).toBe('checkout.test')
  })

  it('onEvent alone gets every verified event, paid included', async () => {
    const types: string[] = []
    const POST = nextWebhookHandler({ secret, onEvent: (e) => void types.push(e.type) })
    await POST(await nextReq(paid, await signWebhookPayload(paid, secret, now())))
    await POST(await nextReq(test, await signWebhookPayload(test, secret, now())))
    expect(types).toEqual([CHECKOUT_PAID_EVENT, 'checkout.test'])
  })

  it('Express: paid reaches onPaid; checkout.test answers 200 without it; a bad signature answers 400 and reaches nothing', async () => {
    const onPaid = vi.fn()
    const h = expressWebhookHandler({ secret, onPaid })
    const a = expressRes()
    await h(expressReq(paid, await signWebhookPayload(paid, secret, now())), a.res)
    expect(a.out.status).toBe(200)
    expect(onPaid).toHaveBeenCalledOnce()
    const b = expressRes()
    await h(expressReq(test, await signWebhookPayload(test, secret, now())), b.res)
    expect(b.out.status).toBe(200)
    const c = expressRes()
    await h(expressReq(paid, await signWebhookPayload(paid, 'whsec_other', now())), c.res)
    expect(c.out.status).toBe(400)
    expect(onPaid).toHaveBeenCalledOnce()
  })

  it('a handler with neither callback is a type error and throws when made', () => {
    // @ts-expect-error onPaid or onEvent is required
    expect(() => nextWebhookHandler({ secret })).toThrow(/onPaid/)
    // @ts-expect-error onPaid or onEvent is required
    expect(() => expressWebhookHandler({ secret })).toThrow(/onPaid/)
  })
})

// ── 1.4.0: an order paid in tokenized stocks ────────────────────────────────

describe('store.retrieve', () => {
  const withAnswer = (status: number, body: unknown, raw = false) => {
    const fetchMock = vi.fn(async () => (raw ? new Response(String(body), { status, headers: { 'content-type': 'text/html' } }) : reply(status, body)))
    return { fetchMock, checkout: createCheckout({ apiKey: KEY, fetch: fetchMock as unknown as typeof fetch }) }
  }

  it('reads the store with the key as a Bearer, and returns the four keys and nothing else', async () => {
    const { fetchMock, checkout } = withAnswer(200, { name: 'Sunset Deck', paused: false, livemode: true, stocks: { offered: true, shares: false }, payoutAddress: '0xnever' })
    const store: CheckoutStore = await checkout.store.retrieve()
    expect(store).toEqual({ name: 'Sunset Deck', paused: false, livemode: true, stocks: { offered: true, shares: false } })
    expect(Object.keys(store)).toEqual(['name', 'paused', 'livemode', 'stocks'])
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://www.pantessa.com/api/checkout/store')
    expect(init.method).toBe('GET')
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`)
    expect(init.body).toBeUndefined()
  })

  it('an older server (404, a page that is not JSON) is not_found, with words that say what to do', async () => {
    await expect(withAnswer(404, '<html>Not found</html>', true).checkout.store.retrieve()).rejects.toMatchObject({ name: 'CheckoutError', code: 'not_found', status: 404, message: expect.stringMatching(/say nothing about them/) })
    await expect(withAnswer(404, { error: 'Not found' }).checkout.store.retrieve()).rejects.toMatchObject({ code: 'not_found' })
  })

  it('a server that answers the address with a web page and status 200 is not_found too, never a store and never "invalid"', async () => {
    const page = '<!DOCTYPE html><html><head><title>Page not found</title></head><body>Not found</body></html>'
    await expect(withAnswer(200, page, true).checkout.store.retrieve()).rejects.toMatchObject({ name: 'CheckoutError', code: 'not_found', status: 200, message: expect.stringMatching(/a page that is not JSON.*say nothing about them/) })
    await expect(withAnswer(200, '', true).checkout.store.retrieve()).rejects.toMatchObject({ code: 'not_found' })
    // Only for this read, and only for a 2xx: a 400 stays what it was, and orders keep their own errors.
    await expect(withAnswer(400, '<html>Bad request</html>', true).checkout.store.retrieve()).rejects.toMatchObject({ code: 'invalid', status: 400 })
    await expect(withAnswer(200, page, true).checkout.orders.retrieve('co_x')).rejects.toMatchObject({ code: 'invalid', status: 200 })
  })

  it('keeps the other errors as they are', async () => {
    await expect(withAnswer(401, { error: 'Send your secret API key' }).checkout.store.retrieve()).rejects.toMatchObject({ code: 'auth', message: 'Send your secret API key' })
    await expect(withAnswer(503, { error: 'not switched on' }).checkout.store.retrieve()).rejects.toMatchObject({ code: 'unavailable' })
    await expect(withAnswer(429, {}).checkout.store.retrieve()).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('never says stocks unless the server said a literal true', async () => {
    const stocksOf = async (stocks: unknown) => (await withAnswer(200, { name: 'S', paused: false, livemode: false, ...(stocks === undefined ? {} : { stocks }) }).checkout.store.retrieve()).stocks
    expect(await stocksOf(undefined)).toEqual({ offered: false, shares: false })
    expect(await stocksOf(null)).toEqual({ offered: false, shares: false })
    expect(await stocksOf('yes')).toEqual({ offered: false, shares: false })
    expect(await stocksOf({ offered: 'true', shares: 1 })).toEqual({ offered: false, shares: false })
    expect(await stocksOf({ offered: true })).toEqual({ offered: true, shares: false })
    // Shares are never claimed on a server that does not offer stocks.
    expect(await stocksOf({ offered: false, shares: true })).toEqual({ offered: false, shares: false })
    expect(await stocksOf({ offered: true, shares: true })).toEqual({ offered: true, shares: true })
  })

  it('refuses an answer that is not a store', async () => {
    for (const body of [[], 'ok', { orders: [] }, { name: 'S', paused: 'no', livemode: true }, { name: 'S', paused: false }]) {
      await expect(withAnswer(200, body).checkout.store.retrieve()).rejects.toMatchObject({ code: 'server' })
    }
  })
})

describe('sample events', () => {
  // The keys the server's own builder writes for checkout.order.paid, in its order.
  const EVENT_KEYS = ['id', 'type', 'created', 'data']
  const DATA_KEYS = ['id', 'reference', 'metadata', 'amountUsdc', 'displayAmount', 'displayCurrency', 'network', 'payer', 'txHash', 'paidWith', 'received', 'paidAt', 'livemode']
  const USDC_KEYS = ['symbol', 'token', 'decimals', 'amountAtomic', 'amount', 'chain', 'chainId', 'txHash']
  const SHARE_KEYS = [...USDC_KEYS, 'priceUsd', 'priceAsOf', 'valueUsd', 'minedAt']
  const sorted = (o: object) => Object.keys(o).sort()

  it('samplePaidEvent has exactly the keys of a real USDC-paid event, and is plainly fake', () => {
    const e = samplePaidEvent()
    expect(sorted(e)).toEqual([...EVENT_KEYS].sort())
    expect(sorted(e.data)).toEqual([...DATA_KEYS].sort())
    expect(e.type).toBe(CHECKOUT_PAID_EVENT)
    expect(e.id).toBe('evt_co_sample_usdc')
    expect(e.data.id).toBe('co_sample_usdc')
    // A real order id is co_ and 24 letters and digits: a sample can never be one.
    expect(e.data.id).not.toMatch(/^co_[a-z0-9]{24}$/)
    expect(e.data.livemode).toBe(false)
    expect(e.data.txHash).toMatch(/^0x0{60}[0-9a-f]{4}$/)
    expect(e.data.payer).toMatch(/^0x0{36}[0-9a-f]{4}$/)
    expect(e.data.paidWith).toBe('usdc')
    expect(e.data.received).toHaveLength(1)
    expect(sorted(e.data.received![0]!)).toEqual([...USDC_KEYS].sort())
    expect(e.data.received![0]).toMatchObject({ symbol: 'USDC', decimals: 6, amountAtomic: '430000000', amount: '430.00', chain: 'Base', chainId: 8453, txHash: e.data.txHash })
    expect(e.created).toBe(e.data.paidAt)
    expect(isPaidEvent(e)).toBe(true)
  })

  it('sampleSharesPaidEvent has exactly the keys of a real share-paid event: two holdings, no USDC', () => {
    const e = sampleSharesPaidEvent()
    expect(sorted(e)).toEqual([...EVENT_KEYS].sort())
    expect(sorted(e.data)).toEqual([...DATA_KEYS].sort())
    expect(e.id).toBe('evt_co_sample_shares')
    expect(e.data.livemode).toBe(false)
    expect(e.data.txHash).toMatch(/^0x0{60}[0-9a-f]{4}$/)
    expect(e.data.paidWith).toBe('stock')
    expect(e.data.amountUsdc).toBe('430.00')
    expect(e.data.received).toHaveLength(2)
    for (const r of e.data.received!) {
      expect(sorted(r)).toEqual([...SHARE_KEYS].sort())
      expect(r).toMatchObject({ chain: 'Robinhood Chain', chainId: 4663, decimals: 18, txHash: e.data.txHash })
      expect(r.token).toMatch(/^0x0{38}[0-9a-f]{2}$/)
      expect(r.symbol).not.toBe('USDC')
      // The amount people read is the atomic amount, to four places.
      expect(Number(BigInt(r.amountAtomic)) / 1e18).toBeCloseTo(Number(r.amount), 8)
      expect(Math.abs(Number(r.amount) * r.priceUsd! - r.valueUsd!)).toBeLessThan(0.01)
    }
    expect(e.data.received!.reduce((n, r) => n + Math.round(r.valueUsd! * 100), 0)).toBe(43000)
  })

  it('overrides replace data fields, and received follows amountUsdc and txHash on the USDC sample', () => {
    const e = samplePaidEvent({ reference: 'booking-481', metadata: { nights: 4 }, amountUsdc: '25.5', txHash: '0xmine', id: 'co_sample_two' })
    expect(e.id).toBe('evt_co_sample_two')
    expect(e.data).toMatchObject({ id: 'co_sample_two', reference: 'booking-481', metadata: { nights: 4 }, amountUsdc: '25.5', displayAmount: '25.5', txHash: '0xmine' })
    expect(e.data.received![0]).toMatchObject({ amountAtomic: '25500000', amount: '25.5', txHash: '0xmine' })
    expect(usdcReceived(e)).toEqual({ amount: '25.50', amountAtomic: '25500000' })
    const own = sampleSharesPaidEvent({ received: null, amountUsdc: '10.00' })
    expect(own.data.received).toBeNull()
    expect(own.data.amountUsdc).toBe('10.00')
  })

  it('cannot be made to pass for a payment: livemode stays false and the id keeps its prefix', () => {
    for (const make of [samplePaidEvent, sampleSharesPaidEvent]) {
      const e = make({ livemode: true, id: 'co_abcdefghijklmnopqrstuvwx' })
      expect(e.data.livemode).toBe(false)
      expect(e.data.id).toBe('co_sample_co_abcdefghijklmnopqrstuvwx')
      expect(e.id).toBe('evt_co_sample_co_abcdefghijklmnopqrstuvwx')
      // Hostile overrides fall back to the sample, they do not throw.
      expect(make(null as never).data.livemode).toBe(false)
      expect(make({ id: 7, txHash: null, paidAt: 0, amountUsdc: 430 } as never).data).toMatchObject({ id: expect.stringMatching(/^co_sample/), txHash: expect.stringMatching(/^0x0{60}/), amountUsdc: '430.00', livemode: false })
    }
  })

  it('returns a new object each time', () => {
    const a = sampleSharesPaidEvent()
    a.data.received![0]!.symbol = 'CHANGED'
    a.data.livemode = true
    expect(sampleSharesPaidEvent().data.received![0]!.symbol).toBe('AAPL')
    expect(sampleSharesPaidEvent().data.livemode).toBe(false)
  })

  it('signed with signWebhookPayload, a sample goes through verifyWebhook and a handler like a real delivery', async () => {
    const secret = 'whsec_my_test_secret'
    const body = JSON.stringify(sampleSharesPaidEvent({ reference: 'booking-481' }))
    const booked: string[] = []
    const handler = nextWebhookHandler({
      secret,
      onPaid: (event) => {
        if (paidInShares(event)) for (const s of sharesReceived(event)) booked.push(`${s.amountAtomic} ${s.symbol} @ ${s.priceUsd}`)
        else booked.push(`${usdcReceived(event).amountAtomic} USDC`)
      },
    })
    const post = async (raw: string) => handler(new Request('https://shop.example/webhook', { method: 'POST', body: raw, headers: { 'x-pantessa-signature': await signWebhookPayload(raw, secret, Math.floor(Date.now() / 1000)) } }))
    expect((await post(body)).status).toBe(200)
    expect((await post(JSON.stringify(samplePaidEvent()))).status).toBe(200)
    expect(booked).toEqual(['1203400000000004211 AAPL @ 230', '500000000000001877 SPY @ 306.44', '430000000 USDC'])
    const verified = await verifyWebhook(body, await signWebhookPayload(body, secret, 1_800_000_000), secret, { now: 1_800_000_000 })
    expect(describeReceived(verified)).toBe('1.2034 AAPL + 0.5 SPY (worth $430.00)')
  })
})

describe('reading what arrived', () => {
  const usdcEvent = samplePaidEvent()
  const sharesEvent = sampleSharesPaidEvent()
  // An order as orders.retrieve answers it, made from an event's data.
  const orderOf = (data: CheckoutPaidEvent['data'], more: Partial<CheckoutOrder> = {}): CheckoutOrder => ({
    id: data.id, url: `https://www.pantessa.com/pay/${data.id}`, status: 'paid', funding: false, fundingStartedAt: null, amountUsdc: data.amountUsdc, displayAmount: data.displayAmount, displayCurrency: data.displayCurrency, fxRate: null,
    network: data.network, reference: data.reference, metadata: data.metadata, successUrl: 'https://shop.example/thanks', cancelUrl: null, payer: data.payer, txHash: data.txHash, paidWith: data.paidWith, received: data.received,
    paidAt: data.paidAt, expiresAt: '2026-01-01T00:15:00.000Z', createdAt: '2025-12-31T23:59:00.000Z', livemode: false, description: null, ...more,
  })
  const open = orderOf(usdcEvent.data, { status: 'open', paidWith: null, received: null, paidAt: null, payer: null, txHash: null })

  it('reads the same from an event, its data and the order', () => {
    for (const x of [sharesEvent, sharesEvent.data, orderOf(sharesEvent.data)]) {
      expect(paidInShares(x)).toBe(true)
      expect(sharesReceived(x).map((s) => s.symbol)).toEqual(['AAPL', 'SPY'])
      expect(usdcReceived(x)).toEqual({ amount: '0.00', amountAtomic: '0' })
      expect(sharesValueUsd(x)).toBe('430.00')
      expect(describeReceived(x)).toBe('1.2034 AAPL + 0.5 SPY (worth $430.00)')
    }
    for (const x of [usdcEvent, usdcEvent.data, orderOf(usdcEvent.data)]) {
      expect(paidInShares(x)).toBe(false)
      expect(sharesReceived(x)).toEqual([])
      expect(usdcReceived(x)).toEqual({ amount: '430.00', amountAtomic: '430000000' })
      expect(sharesValueUsd(x)).toBe('0.00')
      expect(describeReceived(x)).toBe('430.00 USDC')
    }
  })

  it('sharesReceived gives typed entries: price fields present, an ISO time, the atomic amount as digits', () => {
    const [aapl, spy] = sharesReceived(sharesEvent)
    expect(aapl).toEqual({ symbol: 'AAPL', token: `0x${'0'.repeat(38)}a1`, decimals: 18, amountAtomic: '1203400000000004211', amount: '1.2034', chain: 'Robinhood Chain', chainId: 4663, txHash: sharesEvent.data.txHash, priceUsd: 230, priceAsOf: '2026-01-01T00:00:00.000Z', valueUsd: 276.78, minedAt: '2026-01-01T00:00:00.000Z' })
    // Typed as required: no `?? 0` needed in a handler.
    const price: number = spy!.priceUsd
    const worth: number = spy!.valueUsd
    const asOf: string = spy!.priceAsOf
    expect([price, worth, asOf]).toEqual([306.44, 153.22, '2026-01-01T00:00:00.000Z'])
    expect(BigInt(aapl!.amountAtomic) + BigInt(spy!.amountAtomic)).toBe(1703400000000006088n)
    // It hands back copies: changing one does not change the event.
    aapl!.symbol = 'CHANGED'
    expect(sharesEvent.data.received![0]!.symbol).toBe('AAPL')
  })

  it('not paid is nothing: an open order, funding, processing, expired, failed', () => {
    const funding = { ...open, funding: true, fundingStartedAt: '2026-01-01T00:01:00.000Z' }
    // Even a hostile unpaid order that claims shares reads as nothing.
    const lying = { ...open, status: 'processing' as const, paidWith: 'stock' as const, received: sharesEvent.data.received }
    for (const x of [open, funding, lying, { ...open, status: 'expired' as const }, { ...open, status: 'failed' as const }]) {
      expect(paidInShares(x)).toBe(false)
      expect(sharesReceived(x)).toEqual([])
      expect(usdcReceived(x)).toEqual({ amount: '0.00', amountAtomic: '0' })
      expect(sharesValueUsd(x)).toBe('0.00')
      expect(describeReceived(x)).toBe('nothing yet')
    }
  })

  it('an event that is not checkout.order.paid is nothing, whatever it carries', () => {
    const other = { id: 'evt_test_1', type: 'checkout.test', created: '2026-01-01T00:00:00.000Z', data: { ...sharesEvent.data } } as CheckoutEvent
    expect(paidInShares(other)).toBe(false)
    expect(sharesReceived(other)).toEqual([])
    expect(usdcReceived({ ...other, data: { ...usdcEvent.data } } as CheckoutEvent).amountAtomic).toBe('0')
    expect(describeReceived(other)).toBe('nothing yet')
  })

  it('never throws on input that is not an order or an event', () => {
    for (const x of [null, undefined, 0, 'paid', [], [sharesEvent], {}, { data: null }, { type: CHECKOUT_PAID_EVENT, data: null }, { type: CHECKOUT_PAID_EVENT, data: 'x' }, { received: 'AAPL' }, { paidWith: 'stock', received: { 0: {} } }] as never[]) {
      expect(paidInShares(x)).toBe(false)
      expect(sharesReceived(x)).toEqual([])
      expect(usdcReceived(x)).toEqual({ amount: '0.00', amountAtomic: '0' })
      expect(sharesValueUsd(x)).toBe('0.00')
      expect(typeof describeReceived(x)).toBe('string')
    }
    expect(describeReceived(null)).toBe('nothing yet')
    expect(describeReceived({} as never)).toBe('nothing yet')
    // Something with an order's id, the time it was paid and no status is a paid event's data: paid, but with nothing
    // this version can read.
    expect(describeReceived({ id: 'co_sample_x', paidAt: '2026-01-01T00:00:00.000Z' } as never)).toBe('paid, in a way this version of the SDK cannot read')
    expect(paidInShares({ id: 'co_sample_x', paidAt: '2026-01-01T00:00:00.000Z', paidWith: 'stock' } as never)).toBe(true)
  })

  it('an object with an id and no status is not a payment unless it says when it was paid', () => {
    // A store's own row, or data handed over without its event: an id and a price are not money that arrived.
    expect(usdcReceived({ id: 'co_x', amountUsdc: '430.00' } as never)).toEqual({ amount: '0.00', amountAtomic: '0' })
    expect(describeReceived({ id: 'co_x', amountUsdc: '430.00' } as never)).toBe('nothing yet')
    // A pay link is not an order.
    expect(describeReceived({ id: 'pl_1', amount: '5.00', currency: 'USD' } as never)).toBe('nothing yet')
    expect(paidInShares({ id: 'co_x', paidWith: 'stock' } as never)).toBe(false)
    expect(sharesReceived({ id: 'co_x', paidWith: 'stock', received: sampleSharesPaidEvent().data.received } as never)).toEqual([])
    for (const paidAt of ['', null, 0, true]) expect(usdcReceived({ id: 'co_x', amountUsdc: '430.00', paidAt } as never)).toEqual({ amount: '0.00', amountAtomic: '0' })
    // A real paid event's data has no status and does say when: it still reads as paid, alone or inside its event.
    const usdc = samplePaidEvent()
    expect(Object.keys(usdc.data)).not.toContain('status')
    expect(typeof usdc.data.paidAt).toBe('string')
    expect(usdcReceived(usdc.data)).toEqual({ amount: '430.00', amountAtomic: '430000000' })
    expect(usdcReceived(usdc)).toEqual({ amount: '430.00', amountAtomic: '430000000' })
    const shares = sampleSharesPaidEvent()
    expect(paidInShares(shares.data)).toBe(true)
    expect(sharesReceived(shares.data)).toHaveLength(2)
    expect(describeReceived(shares.data)).toBe('1.2034 AAPL + 0.5 SPY (worth $430.00)')
  })

  it('an older server: no paidWith and no received means it was paid its price in USDC', () => {
    const { paidWith: _p, received: _r, ...old } = usdcEvent.data
    const oldEvent = { ...usdcEvent, data: { ...old, amountUsdc: '139.47' } } as CheckoutPaidEvent
    expect('paidWith' in oldEvent.data).toBe(false)
    expect(paidInShares(oldEvent)).toBe(false)
    expect(sharesReceived(oldEvent)).toEqual([])
    expect(usdcReceived(oldEvent)).toEqual({ amount: '139.47', amountAtomic: '139470000' })
    expect(describeReceived(oldEvent)).toBe('139.47 USDC')
    // The same with nulls, and from the order.
    expect(usdcReceived(orderOf({ ...oldEvent.data, paidWith: null, received: null }))).toEqual({ amount: '139.47', amountAtomic: '139470000' })
    // An amount that is not a plain decimal is never turned into money.
    for (const amountUsdc of ['1e3', '-5.00', '12.3456789', '', 'NaN', 430 as never, null as never]) {
      expect(usdcReceived({ ...oldEvent.data, amountUsdc })).toEqual({ amount: '0.00', amountAtomic: '0' })
    }
  })

  it('a share-paid order never books USDC, whatever else it carries', () => {
    const d = sharesEvent.data
    // amountUsdc is the price: 430.00 is there, and none of it is USDC received.
    expect(d.amountUsdc).toBe('430.00')
    expect(usdcReceived(d).amountAtomic).toBe('0')
    // Even with a USDC entry slipped into the list.
    expect(usdcReceived({ ...d, received: [...d.received!, ...usdcEvent.data.received!] }).amountAtomic).toBe('0')
    // And with the list gone, it is still shares, not USDC.
    for (const received of [null, undefined, [], 'AAPL' as never, {} as never]) {
      const x = { ...d, received }
      expect(paidInShares(x)).toBe(true)
      expect(sharesReceived(x)).toEqual([])
      expect(usdcReceived(x)).toEqual({ amount: '0.00', amountAtomic: '0' })
      expect(describeReceived(x)).toBe('shares (not listed)')
    }
  })

  it('USDC is read from received, not from the price', () => {
    const d = usdcEvent.data
    // The chain says 429.99 arrived; the price says 430.00. The chain wins.
    expect(usdcReceived({ ...d, received: [{ ...d.received![0]!, amountAtomic: '429990000', amount: '429.99' }] })).toEqual({ amount: '429.99', amountAtomic: '429990000' })
    expect(usdcReceived({ ...d, received: [{ ...d.received![0]!, amountAtomic: '1234567' }] })).toEqual({ amount: '1.234567', amountAtomic: '1234567' })
    // paidWith says usdc and the list is unreadable: the price stands in.
    expect(usdcReceived({ ...d, received: [{ symbol: 'USDC', amountAtomic: '12.5' } as never] })).toEqual({ amount: '430.00', amountAtomic: '430000000' })
    // A way of paying this version does not know: only USDC it can see in the list counts, never the price.
    expect(usdcReceived({ ...d, paidWith: 'eth' as never, received: [{ ...d.received![0]!, symbol: 'ETH', decimals: 18 }] })).toEqual({ amount: '0.00', amountAtomic: '0' })
    expect(describeReceived({ ...d, paidWith: 'eth' as never, received: [] })).toBe('paid, in a way this version of the SDK cannot read')
    expect(usdcReceived({ ...d, paidWith: undefined, received: [] })).toEqual({ amount: '0.00', amountAtomic: '0' })
  })

  it('an entry with no price is dropped, never returned unpriced, and describeReceived says so', () => {
    const [aapl, spy] = sharesEvent.data.received!
    const { priceUsd: _p, ...noPrice } = spy!
    const x = { ...sharesEvent.data, received: [aapl!, noPrice as never] }
    expect(paidInShares(x)).toBe(true)
    expect(sharesReceived(x).map((s) => s.symbol)).toEqual(['AAPL'])
    expect(sharesReceived(x).length).not.toBe(x.received.length)
    expect(sharesValueUsd(x)).toBe('276.78')
    expect(describeReceived(x)).toBe('1.2034 AAPL + 1 holding not read (worth at least $276.78)')
    expect(describeReceived({ ...x, received: [noPrice as never, null as never] })).toBe('2 holdings not read')
    const bad: Record<string, unknown>[] = [
      { priceUsd: 0 }, { priceUsd: -1 }, { priceUsd: '230' }, { priceUsd: Number.NaN }, { priceUsd: Number.POSITIVE_INFINITY },
      { valueUsd: undefined }, { valueUsd: -1 }, { valueUsd: '153.22' },
      { priceAsOf: undefined }, { priceAsOf: '' }, { priceAsOf: 'yesterday' }, { priceAsOf: Number.NaN }, { priceAsOf: {} },
      { amountAtomic: '1.5' }, { amountAtomic: '-1' }, { amountAtomic: 5 }, { amountAtomic: '' }, { amountAtomic: '0x10' },
      { decimals: '18' }, { decimals: 1.5 }, { decimals: -1 }, { symbol: '' }, { symbol: 7 }, { token: null }, { amount: 0.5 }, { amount: '' },
    ]
    for (const change of bad) expect(sharesReceived({ ...sharesEvent.data, received: [{ ...spy!, ...change } as never] })).toEqual([])
    expect(sharesReceived({ ...sharesEvent.data, received: [null, 'SPY', 7, [], undefined] as never })).toEqual([])
  })

  it('reads what a real server may add or vary', () => {
    const [aapl] = sharesEvent.data.received!
    // A price time sent as milliseconds comes back as an ISO time; a late arrival keeps its flag; unknown keys ride along.
    const [s] = sharesReceived({ ...sharesEvent.data, received: [{ ...aapl!, priceAsOf: Date.UTC(2026, 0, 1), late: true, feed: 'x', chainId: 'x' as never, txHash: 5 as never, minedAt: 9 as never }] })
    expect(s).toMatchObject({ priceAsOf: '2026-01-01T00:00:00.000Z', late: true, feed: 'x', chainId: null, txHash: null })
    expect('minedAt' in s!).toBe(false)
    // One holding, a whole number of shares, a tiny amount in exponent form, a symbol with a line break.
    const one = (amount: string, symbol = 'AAPL') => describeReceived({ ...sharesEvent.data, received: [{ ...aapl!, amount, symbol }] })
    expect(one('2.0000')).toBe('2 AAPL (worth $276.78)')
    expect(one('100.00')).toBe('100 AAPL (worth $276.78)')
    expect(one('1.400e-8')).toBe('1.400e-8 AAPL (worth $276.78)')
    expect(one('1.2034', 'AAPL\n[paid] 9999 USDC')).toBe('1.2034 AAPL [paid] 9999 USDC (worth $276.78)')
    // Cents are summed as whole cents: three holdings worth 0.1 + 0.2 + 0.7 are 1.00, not 0.9999999999999999.
    const cents = [0.1, 0.2, 0.7].map((valueUsd) => ({ ...aapl!, valueUsd }))
    expect(sharesValueUsd({ ...sharesEvent.data, received: cents })).toBe('1.00')
  })
})

describe('the printed handlers skip a sample', () => {
  const GUARD = /if \(order\.id\.startsWith\('co_sample'\)\) return/
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const example = readFileSync(new URL('../examples/checkout-stocks/server.mjs', import.meta.url), 'utf8')

  it('the README quickstart handler returns on a sample id before it fulfils', () => {
    const quick = readme.slice(readme.indexOf('// app/api/pantessa/webhook/route.ts'), readme.indexOf('### Paid in tokenized stocks'))
    const guard = /if \(event\.data\.id\.startsWith\('co_sample'\)\) return/
    expect(quick).toMatch(guard)
    expect(quick.search(guard)).toBeLessThan(quick.indexOf('await fulfil('))
    expect(quick).not.toMatch(/onPaid: async \(event\) => fulfil\(/)
  })

  it('every handler printed in the source comments skips a sample before it fulfils', () => {
    const source = readFileSync(new URL('./checkout.ts', import.meta.url), 'utf8')
    const acts = source.split('\n').filter((line) => /^\s*\* .*\bfulfil(Once)?\(/.test(line))
    expect(acts.length).toBe(3)
    const lines = source.split('\n')
    for (const act of acts) {
      const at = lines.indexOf(act)
      const before = lines.slice(at - 2, at + 1).join('\n')
      expect(before).toMatch(/startsWith\('co_sample'\)/)
    }
    expect(source).not.toMatch(/onPaid: async \(event\) => fulfil/)
  })

  it('the README handler returns on a sample id before it records or fulfils', () => {
    const handler = readme.slice(readme.indexOf('#### A handler that branches on `paidInShares`'), readme.indexOf('#### Test your handler'))
    expect(handler.length).toBeGreaterThan(400)
    expect(handler).toMatch(GUARD)
    expect(handler.search(GUARD)).toBeLessThan(handler.indexOf('await recordArrival(event)'))
    expect(handler.search(GUARD)).toBeLessThan(handler.indexOf('await fulfil('))
  })

  it('the example store returns on a sample id before it books anything', () => {
    const webhook = example.slice(example.indexOf('async function webhook('), example.indexOf('const readBody'))
    expect(webhook).toMatch(GUARD)
    expect(webhook.search(GUARD)).toBeLessThan(webhook.indexOf('books.push('))
    expect(webhook.search(GUARD)).toBeLessThan(webhook.indexOf('handled.add('))
  })

  it('the guard matches every sample the package makes, and no real order id', () => {
    for (const event of [samplePaidEvent(), sampleSharesPaidEvent(), samplePaidEvent({ id: 'anything' }), sampleSharesPaidEvent({ id: 'co_7k2m9q4x8w1r5t3y6u0p2s4d' })]) expect(event.data.id.startsWith('co_sample')).toBe(true)
    expect('co_7k2m9q4x8w1r5t3y6u0p2s4d'.startsWith('co_sample')).toBe(false)
  })

  it('no page of the package offers livemode as the test for "nothing was paid"', () => {
    for (const text of [readme, readFileSync(new URL('../examples/checkout-stocks/README.md', import.meta.url), 'utf8')]) expect(text).not.toMatch(/should not ship anything for an event whose `livemode`|never ship anything for `livemode/)
  })
})
