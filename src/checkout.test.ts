import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { CHECKOUT_PAID_EVENT, CheckoutError, createCheckout, signWebhookPayload, verifyWebhook } from './checkout.js'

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
    expect(event.data.reference).toBe('booking-481')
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
