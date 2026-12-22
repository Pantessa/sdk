import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { CHECKOUT_PAID_EVENT, CheckoutError, createCheckout, expressWebhookHandler, isPaidEvent, nextWebhookHandler, signWebhookPayload, verifyWebhook, type CheckoutEvent } from './checkout.js'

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
