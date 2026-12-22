/**
 * `pantessa/checkout` — take a USDC payment on your own site, paid straight to you.
 *
 * Pantessa Checkout has the shape of a hosted card checkout: your SERVER makes an
 * order with your secret key, you send the buyer to the hosted pay page, and you
 * learn it was paid from a signed webhook (or by reading the order). The money
 * goes from the buyer's wallet straight to your payout address: USDC on Base, or,
 * for a store that opted in, shares on Robinhood Chain as they are. Pantessa
 * never holds the money.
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
 * if (isPaidEvent(event)) fulfil(event.data.reference)
 * ```
 *
 * Or let a helper read the raw body and verify for you, and call `onPaid` for a
 * paid order only: `nextWebhookHandler` for a Next.js route handler (any
 * `Request` → `Response` runtime), and `expressWebhookHandler` for Express.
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
  /**
   * One plain line the buyer reads on the pay page: what the payment is for (`'4 nights in Ericeira'`). Plain text of
   * at most 160 characters; markup and control characters are removed. Needs a server that accepts it; an older
   * server ignores it.
   */
  description?: string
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
  /** What the buyer reads on the pay page, as the server cleaned it; null when the order has none. Absent from older servers. */
  description?: string | null
}

/** One thing that arrived for a paid order: USDC on Base, or shares on Robinhood Chain for a store that takes them. */
export interface CheckoutReceived {
  symbol: string
  /** The token contract. */
  token: string
  decimals: number
  amountAtomic: string
  /** Decimal string. */
  amount: string
  chain: string
  chainId: number | null
  txHash: string | null
  /** Shares only: the price each was valued at, when that price was read, and their worth in dollars. */
  priceUsd?: number
  priceAsOf?: string | number
  valueUsd?: number
  [key: string]: unknown
}

/** How a paid order was paid: `usdc`, or `stock` when shares were received as they are (then no USDC moved). */
export type CheckoutPaidWith = 'usdc' | 'stock'

export interface CheckoutOrder extends CheckoutOrderCreated {
  /** True while the buyer converts what they hold into USDC to pay. The status stays `open`: keep holding stock for it. */
  funding?: boolean
  fundingStartedAt?: string | null
  /** The pay link this order was opened from. Absent on an order a server made directly. */
  payLink?: string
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
  /** Set once paid. */
  paidWith?: CheckoutPaidWith | null
  /** Set once paid: what arrived, read from the chain. */
  received?: CheckoutReceived[] | null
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
    /** `amountUsdc` is the order's price in dollars; when this is `stock` no USDC moved and `received` lists the shares. */
    paidWith?: CheckoutPaidWith | null
    received?: CheckoutReceived[] | null
    paidAt: string
    livemode: boolean
    [key: string]: unknown
  }
}

/**
 * An event this version of the SDK has no type for. New event types can be added on the server at any time;
 * `verifyWebhook` returns them verified instead of throwing, so answer 2xx and ignore what you do not handle.
 */
export interface CheckoutOtherEvent {
  id: string
  type: string
  created?: string
  /**
   * Whatever the event carries; `{}` when it carries nothing. Loosely typed on purpose, so that code written as
   * `if (event.type === 'checkout.order.paid') use(event.data.reference)` keeps compiling. `isPaidEvent` narrows exactly.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: Record<string, any>
  [key: string]: unknown
}

/** What `verifyWebhook` returns. Narrow it with `isPaidEvent(event)`. */
export type CheckoutEvent = CheckoutPaidEvent | CheckoutOtherEvent

/** True for `checkout.order.paid`: then `event.data` is the paid order. */
export const isPaidEvent = (event: CheckoutEvent): event is CheckoutPaidEvent => event.type === CHECKOUT_PAID_EVENT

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
 *
 * An event type this SDK does not know is returned verified, not refused: check `isPaidEvent(event)` (or
 * `event.type`) and answer 2xx to the rest.
 */
export async function verifyWebhook(rawBody: string, signatureHeader: string | null | undefined, secret: string, opts: { toleranceSeconds?: number; now?: number } = {}): Promise<CheckoutEvent> {
  const bad = (why: string) => new CheckoutError('signature', `Webhook not verified: ${why}.`)
  if (!secret) throw bad('no webhook secret was given')
  if (typeof rawBody !== 'string') throw bad('the body must be the raw request body as a string, read before any JSON parsing')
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
  let event: CheckoutEvent
  try {
    event = JSON.parse(rawBody) as CheckoutEvent
  } catch {
    throw bad('the body is not JSON')
  }
  if (!event || typeof event !== 'object' || typeof event.id !== 'string' || typeof event.type !== 'string') throw bad('the body is not a checkout event')
  if (event.type === CHECKOUT_PAID_EVENT && (!event.data || typeof event.data !== 'object' || typeof (event.data as { id?: unknown }).id !== 'string')) throw bad('the paid event carries no order')
  if (!event.data || typeof event.data !== 'object') event.data = {}
  return event
}

// ── Route helpers: read the RAW body, verify, then hand you the event ──────────

interface WebhookHandlerBase {
  /** Your webhook secret (`whsec_…`), shown once on pantessa.com/dashboard/checkout. Read it from the environment. */
  secret: string | undefined
  toleranceSeconds?: number
}

/**
 * What a webhook route helper runs. Give `onPaid`, `onEvent`, or both. Giving neither is a type error, and throws
 * a TypeError when the helper is made.
 *
 * - `onPaid(event)`: called ONLY for `checkout.order.paid`, with the narrowed paid event. Fulfil here.
 * - `onEvent(event)`: the catch-all. With `onPaid` given, it receives every OTHER verified event (never the paid
 *   one, so nothing is fulfilled twice). Without `onPaid`, it receives every verified event, paid included: check
 *   `isPaidEvent(event)` before you fulfil.
 *
 * A verified event that no callback takes is answered 200. Return normally to answer 200; throw to answer 500, and
 * Pantessa delivers the same event (same `event.id`) again later. Handle each id once.
 */
export type WebhookHandlerOptions = WebhookHandlerBase &
  (
    | { onPaid: (event: CheckoutPaidEvent) => unknown | Promise<unknown>; onEvent?: (event: CheckoutEvent) => unknown | Promise<unknown> }
    | { onPaid?: undefined; onEvent: (event: CheckoutEvent) => unknown | Promise<unknown> }
  )

function dispatcher(options: WebhookHandlerOptions): (event: CheckoutEvent) => Promise<void> {
  const { onPaid, onEvent } = options as { onPaid?: (e: CheckoutPaidEvent) => unknown; onEvent?: (e: CheckoutEvent) => unknown }
  if (typeof onPaid !== 'function' && typeof onEvent !== 'function') throw new TypeError('Pantessa webhook handler: give onPaid (called for checkout.order.paid only) or onEvent (called for every verified event).')
  return async (event) => {
    if (onPaid) {
      if (isPaidEvent(event)) await onPaid(event)
      else if (onEvent) await onEvent(event)
      return
    }
    await onEvent!(event)
  }
}

const answer = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/**
 * A Next.js App Router route handler (and any runtime with `Request` and `Response`: Remix, Hono, Bun, workers).
 * It reads the raw body with `request.text()` before anything parses it, verifies the signature, and calls `onPaid`
 * for a paid order only. Every other verified event is answered 200 (or passed to `onEvent`, if you give one).
 *
 * ```ts
 * // app/api/pantessa/webhook/route.ts
 * import { nextWebhookHandler } from 'pantessa/checkout'
 * export const POST = nextWebhookHandler({
 *   secret: process.env.PANTESSA_WEBHOOK_SECRET,
 *   onPaid: async (event) => fulfilOnce(event.id, event.data.reference),
 * })
 * ```
 *
 * Answers 400 to a delivery that is not verified (no callback runs), 500 when the secret is unset or a callback
 * throws, else 200. Throws a TypeError at construction when neither `onPaid` nor `onEvent` is given.
 */
export function nextWebhookHandler(options: WebhookHandlerOptions): (request: Request) => Promise<Response> {
  const dispatch = dispatcher(options)
  return async (request) => {
    if (!options.secret) return answer(500, { error: 'PANTESSA_WEBHOOK_SECRET is not set on this server.' })
    const raw = await request.text()
    let event: CheckoutEvent
    try {
      event = await verifyWebhook(raw, request.headers.get('x-pantessa-signature'), options.secret, { toleranceSeconds: options.toleranceSeconds })
    } catch (err) {
      return answer(400, { error: err instanceof Error ? err.message : 'Webhook not verified.' })
    }
    try {
      await dispatch(event)
    } catch {
      return answer(500, { error: 'The handler failed. Pantessa will deliver this event again.' })
    }
    return answer(200, { received: true })
  }
}

/** The parts of an Express (or Node `http`) request and response the helper uses. No dependency on Express. */
export interface NodeWebhookRequest {
  headers: Record<string, string | string[] | undefined>
  body?: unknown
  readonly readableEnded?: boolean
  on(event: 'data', listener: (chunk: unknown) => void): unknown
  on(event: 'end', listener: () => void): unknown
  on(event: 'error', listener: (err: unknown) => void): unknown
}
export interface NodeWebhookResponse {
  status(code: number): { json(body: unknown): unknown }
}

const NOT_RAW = 'The webhook body was already parsed as JSON, so its signature cannot be checked. Mount this route with express.raw({ type: "application/json" }), or before express.json().'

function rawBodyOf(req: NodeWebhookRequest): Promise<string | null> {
  const b = req.body
  if (typeof b === 'string') return Promise.resolve(b)
  if (b instanceof Uint8Array) return Promise.resolve(new TextDecoder().decode(b))
  // Something already parsed it (express.json()): the exact bytes are gone.
  if (b !== undefined && b !== null && !(typeof b === 'object' && Object.keys(b as object).length === 0 && req.readableEnded === false)) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    req.on('data', (c) => chunks.push(typeof c === 'string' ? new TextEncoder().encode(c) : (c as Uint8Array)))
    req.on('end', () => {
      const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
      let at = 0
      for (const c of chunks) {
        all.set(c, at)
        at += c.length
      }
      resolve(new TextDecoder().decode(all))
    })
    req.on('error', reject)
  })
}

/**
 * An Express handler. It verifies against the RAW body: mount it with `express.raw({ type: 'application/json' })`, or
 * anywhere before `express.json()` and it reads the stream itself. A body some parser already turned into an object
 * is refused with a 500 that says how to mount it, because its signature can no longer be checked.
 *
 * ```ts
 * import express from 'express'
 * import { expressWebhookHandler } from 'pantessa/checkout'
 * const app = express()
 * app.post('/pantessa/webhook', express.raw({ type: 'application/json' }), expressWebhookHandler({
 *   secret: process.env.PANTESSA_WEBHOOK_SECRET,
 *   onPaid: async (event) => fulfilOnce(event.id, event.data.reference), // checkout.order.paid only
 * }))
 * app.use(express.json()) // the rest of your app, after the webhook route
 * ```
 */
export function expressWebhookHandler(options: WebhookHandlerOptions): (req: NodeWebhookRequest, res: NodeWebhookResponse) => Promise<void> {
  const dispatch = dispatcher(options)
  return async (req, res) => {
    if (!options.secret) {
      res.status(500).json({ error: 'PANTESSA_WEBHOOK_SECRET is not set on this server.' })
      return
    }
    let raw: string | null
    try {
      raw = await rawBodyOf(req)
    } catch {
      res.status(400).json({ error: 'The request body could not be read.' })
      return
    }
    if (raw === null) {
      res.status(500).json({ error: NOT_RAW })
      return
    }
    const header = req.headers['x-pantessa-signature']
    let event: CheckoutEvent
    try {
      event = await verifyWebhook(raw, Array.isArray(header) ? header[0] : header, options.secret, { toleranceSeconds: options.toleranceSeconds })
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Webhook not verified.' })
      return
    }
    try {
      await dispatch(event)
    } catch {
      res.status(500).json({ error: 'The handler failed. Pantessa will deliver this event again.' })
      return
    }
    res.status(200).json({ received: true })
  }
}
