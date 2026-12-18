/**
 * `pantessa/checkout` — take a USDC payment on your own site, paid straight to you.
 *
 * Pantessa Checkout has the shape of a hosted card checkout: your SERVER makes an
 * order with your secret key, you send the buyer to the hosted pay page, and you
 * learn it was paid from a signed webhook (or by reading the order). The buyer
 * signs one USDC authorization on Base whose recipient is your payout address;
 * Pantessa never holds the money.
 *
 * ```ts
 * import { createCheckout, verifyWebhook } from 'pantessa/checkout'
 *
 * const checkout = createCheckout({ apiKey: process.env.PANTESSA_API_KEY! })
 * const order = await checkout.orders.create({
 *   amount: '120.00', currency: 'EUR', reference: 'booking-481',
 *   successUrl: 'https://shop.example/thanks', cancelUrl: 'https://shop.example/cart',
 * })
 * // redirect the buyer to order.url, then in your webhook route:
 * const event = await verifyWebhook(rawBody, req.headers.get('x-pantessa-signature'), process.env.PANTESSA_WEBHOOK_SECRET!)
 * if (event.type === 'checkout.order.paid') fulfil(event.data.reference)
 * ```
 *
 * There is no field for a receiving address, on purpose: an order is always paid
 * to the payout address you set while signed in on pantessa.com/dashboard/checkout.
 * A leaked API key can make orders; it cannot change where they are paid.
 *
 * Server-side only: the API key is a secret. No dependencies: `fetch` and Web
 * Crypto, so it runs on Node 18+, edge runtimes and workers alike.
 */

export const CHECKOUT_DEFAULT_BASE_URL = 'https://www.pantessa.com'

/** `processing`: one payment took the order and is being confirmed on chain. Treat it like `open` that must not be re-sold. */
export type CheckoutOrderStatus = 'open' | 'processing' | 'paid' | 'expired' | 'failed'
export type CheckoutCurrency = 'USD' | 'EUR'
export type CheckoutMetadata = Record<string, string | number | boolean | null>

export interface CheckoutOrderInput {
  /** In `currency`, at most two decimals: `120`, `'120.50'`. */
  amount: number | string
  /** `USD` (one dollar is one USDC) or `EUR` (converted at the ECB daily reference rate when the order is made, held until it expires). */
  currency: CheckoutCurrency
  /** Your own id for what is being paid. Up to 200 characters. Comes back on the order and the webhook. */
  reference?: string
  /** Small and flat: up to 20 keys, 2,000 characters. Never shown on the pay page. */
  metadata?: CheckoutMetadata
  /** Where the buyer lands after paying; `?order=<id>` is added. https. */
  successUrl: string
  /** Where "Back" on the pay page goes. https. */
  cancelUrl?: string
  /** 60 to 1800. Default 900 (15 minutes). */
  expiresInSeconds?: number
}

/** What `orders.create` answers. */
export interface CheckoutOrderCreated {
  id: string
  /** The hosted pay page. Redirect the buyer here. */
  url: string
  /** The USDC the buyer will pay, as a decimal string (`'139.47'`). */
  amountUsdc: string
  expiresAt: string
  status: CheckoutOrderStatus
  /** False for a test order (a testnet or a drill). */
  livemode: boolean
}

export interface CheckoutOrder extends CheckoutOrderCreated {
  displayAmount: string
  displayCurrency: CheckoutCurrency
  /** USD per EUR used for a euro order, else null. */
  fxRate: number | null
  network: string
  reference: string | null
  metadata: CheckoutMetadata | null
  successUrl: string
  cancelUrl: string | null
  /** The wallet that paid, lower-cased. */
  payer: string | null
  txHash: string | null
  paidAt: string | null
  createdAt: string
}

export interface CheckoutOrderList {
  /** Newest first. */
  status?: CheckoutOrderStatus
  /** Orders made at or after this time. */
  since?: Date | string
  /** 1 to 500. Default 100. */
  limit?: number
}

export const CHECKOUT_PAID_EVENT = 'checkout.order.paid'

export interface CheckoutPaidEvent {
  /** The same on every retry of a delivery: handle an id once. */
  id: string
  type: typeof CHECKOUT_PAID_EVENT
  created: string
  data: {
    id: string
    reference: string | null
    metadata: CheckoutMetadata | null
    amountUsdc: string
    displayAmount: string
    displayCurrency: CheckoutCurrency
    network: string
    payer: string
    txHash: string
    paidAt: string
    livemode: boolean
  }
}

export type CheckoutErrorCode =
  /** The request never got an answer (network, DNS, timeout). */
  | 'network'
  /** 401 or 403: the key is missing, wrong, paused, or its wallet has no merchant. */
  | 'auth'
  /** 400: the order was refused; `message` says which field. */
  | 'invalid'
  | 'not_found'
  | 'rate_limited'
  /** 503: Checkout is off on that server, or a euro rate could not be read. Nothing was made. */
  | 'unavailable'
  | 'server'
  /** verifyWebhook: the header is missing, malformed, too old, or the signature is not ours. */
  | 'signature'

export class CheckoutError extends Error {
  readonly code: CheckoutErrorCode
  readonly status?: number
  constructor(code: CheckoutErrorCode, message: string, status?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'CheckoutError'
    this.code = code
    this.status = status
  }
}

export interface CheckoutOptions {
  /** Your secret API key (`yf_…`, from pantessa.com/dashboard/keys). Server-side only. */
  apiKey: string
  /** Default `https://www.pantessa.com`. */
  baseUrl?: string
  /** Default: the global `fetch`. */
  fetch?: typeof fetch
}

export interface Checkout {
  orders: {
    create(input: CheckoutOrderInput): Promise<CheckoutOrderCreated>
    retrieve(id: string): Promise<CheckoutOrder>
    list(query?: CheckoutOrderList): Promise<CheckoutOrder[]>
  }
}

const codeFor = (status: number): CheckoutErrorCode => (status === 401 || status === 403 ? 'auth' : status === 404 ? 'not_found' : status === 429 ? 'rate_limited' : status === 503 ? 'unavailable' : status >= 500 ? 'server' : 'invalid')

export function createCheckout(options: CheckoutOptions): Checkout {
  if (!/^yf_[0-9a-f]{64}$/i.test(options.apiKey ?? '')) throw new CheckoutError('auth', 'createCheckout needs your secret API key (yf_…). Make one on pantessa.com/dashboard/keys.')
  const base = (options.baseUrl ?? CHECKOUT_DEFAULT_BASE_URL).replace(/\/+$/, '')
  const call = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    const doFetch = options.fetch ?? globalThis.fetch
    let res: Response
    try {
      res = await doFetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${options.apiKey}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' })
    } catch (err) {
      throw new CheckoutError('network', 'Pantessa Checkout did not answer.', undefined, err)
    }
    const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null
    if (!res.ok || data === null) throw new CheckoutError(codeFor(res.status), data?.error ?? `Pantessa Checkout answered ${res.status}.`, res.status)
    return data
  }
  return {
    orders: {
      create: (input) => call<CheckoutOrderCreated>('POST', '/api/checkout/orders', input),
      retrieve: (id) => call<CheckoutOrder>('GET', `/api/checkout/orders/${encodeURIComponent(id)}`),
      list: async (query = {}) => {
        const q = new URLSearchParams()
        if (query.status) q.set('status', query.status)
        if (query.since) q.set('since', query.since instanceof Date ? query.since.toISOString() : query.since)
        if (query.limit) q.set('limit', String(query.limit))
        const qs = q.toString()
        return (await call<{ orders: CheckoutOrder[] }>('GET', `/api/checkout/orders${qs ? `?${qs}` : ''}`)).orders
      },
    },
  }
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')

/** `t=<unix seconds>,v1=HMAC-SHA256(secret, "<t>.<rawBody>")` as lower-case hex: what Pantessa puts in `X-Pantessa-Signature`. */
export async function signWebhookPayload(rawBody: string, secret: string, timestamp: number): Promise<string> {
  const enc = new TextEncoder()
  const key = await globalThis.crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return `t=${timestamp},v1=${hex(await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${rawBody}`)))}`
}

/**
 * Check a webhook really came from Pantessa and read its event. Pass the RAW request body (the exact bytes, before any
 * JSON parsing), the `X-Pantessa-Signature` header and your webhook secret. Throws `CheckoutError('signature')` when
 * the header is missing or malformed, older than `toleranceSeconds` (default 300), or not signed with your secret.
 * A delivery is retried with the same `event.id`: handle each id once.
 */
export async function verifyWebhook(rawBody: string, signatureHeader: string | null | undefined, secret: string, opts: { toleranceSeconds?: number; now?: number } = {}): Promise<CheckoutPaidEvent> {
  const bad = (why: string) => new CheckoutError('signature', `Webhook not verified: ${why}.`)
  if (!secret) throw bad('no webhook secret was given')
  const parts = new Map((signatureHeader ?? '').split(',').map((kv) => kv.trim().split('=') as [string, string]))
  const t = Number(parts.get('t'))
  const v1 = parts.get('v1') ?? ''
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/.test(v1)) throw bad('the signature header is missing or malformed')
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  if (Math.abs(now - t) > (opts.toleranceSeconds ?? 300)) throw bad('the timestamp is outside the tolerance')
  const want = (await signWebhookPayload(rawBody, secret, t)).split('v1=')[1] ?? ''
  if (want.length !== v1.length) throw bad('the signature does not match')
  // Constant time: every character is compared whatever the first difference.
  let diff = 0
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ v1.charCodeAt(i)
  if (diff !== 0) throw bad('the signature does not match')
  let event: CheckoutPaidEvent
  try {
    event = JSON.parse(rawBody) as CheckoutPaidEvent
  } catch {
    throw bad('the body is not JSON')
  }
  if (!event || typeof event.id !== 'string' || typeof event.type !== 'string' || !event.data || typeof event.data.id !== 'string') throw bad('the body is not a checkout event')
  return event
}
