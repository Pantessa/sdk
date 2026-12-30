/**
 * `pantessa/checkout` — take a payment on your own site, in USDC or in tokenized stocks, paid straight to you.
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
 * // A sample event is not a payment: its order id starts co_sample. Answer 200; ship nothing, record nothing.
 * if (isPaidEvent(event) && !event.data.id.startsWith('co_sample')) fulfil(event.data.reference)
 * ```
 *
 * Or let a helper read the raw body and verify for you, and call `onPaid` for a
 * paid order only: `nextWebhookHandler` for a Next.js route handler (any
 * `Request` → `Response` runtime), and `expressWebhookHandler` for Express.
 *
 * A buyer who holds tokenized stocks can pay in one of two ways, and your code must keep them apart:
 * sold for USDC in the buyer's own wallet (you receive USDC, `paidWith` is `usdc`, nothing changes for you), or,
 * for a store that opted in, shares as they are (`paidWith` is `stock`, no USDC moved, `received` lists the shares).
 * Fulfil both the same way: paid is paid. Record them differently: `paidInShares`, `sharesReceived`, `usdcReceived`
 * and `describeReceived` read what arrived, and `samplePaidEvent` / `sampleSharesPaidEvent` let you test your handler.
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

/**
 * One holding of shares that arrived, as `sharesReceived` returns it: the price fields are always there and typed,
 * so your records never hold an unpriced share by accident.
 */
export interface CheckoutShareReceived extends CheckoutReceived {
  /** Dollars per share: the price the server read when it priced this payment. */
  priceUsd: number
  /** When that price was printed, as an ISO time. */
  priceAsOf: string
  /** What these shares were worth at that price, in dollars, to the cent. Their worth moves with the market afterwards. */
  valueUsd: number
  /** When the transaction was mined, where the server read it. */
  minedAt?: string
  /** True when the shares arrived after the order's hold ran out. The order is paid all the same. */
  late?: boolean
}

/** The USDC that arrived, as `usdcReceived` returns it. Both are strings: do sums on `amountAtomic` with `BigInt`, never on floats. */
export interface CheckoutUsdcReceived {
  /** Decimal string with at least two decimals: `'430.00'`. `'0.00'` when no USDC arrived. */
  amount: string
  /** The same amount in USDC's smallest unit (six decimals): `'430000000'`. `'0'` when no USDC arrived. */
  amountAtomic: string
}

/** How a paid order was paid: `usdc`, or `stock` when shares were received as they are (then no USDC moved). */
export type CheckoutPaidWith = 'usdc' | 'stock'

export interface CheckoutOrder extends CheckoutOrderCreated {
  /**
   * True while the buyer converts what they hold (a tokenized stock, another coin) into USDC to pay. NOT paid, and it
   * may never be: the status stays `open`. Keep holding stock for it; fulfil only on `status: 'paid'` or the paid event.
   */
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
  /** Set once paid. Absent from a server older than share payments, which is only ever paid in USDC. */
  paidWith?: CheckoutPaidWith | null
  /**
   * Set once paid: what arrived, read from the chain. This, not `amountUsdc`, is what your records should book:
   * `amountUsdc` is the order's price in dollars, and when `paidWith` is `stock` no USDC moved. Read it with
   * `usdcReceived(order)` and `sharesReceived(order)`.
   */
  received?: CheckoutReceived[] | null
  paidAt: string | null
  createdAt: string
}

/** What `store.retrieve` answers: your store as the server knows it. Never an address, a key or a secret. */
export interface CheckoutStore {
  /** The name a buyer reads on the pay page. */
  name: string
  /** True while the store is not taking payments. */
  paused: boolean
  /** What `livemode` will be on an order this key makes now: false on a test network or a drill. */
  livemode: boolean
  stocks: {
    /** This server lets a buyer pay from tokenized stocks at all: sold for USDC in the buyer's own wallet, and you receive USDC. */
    offered: boolean
    /** This store receives shares as they are: it opted in, and the server offers it. Never true while `offered` is false. */
    shares: boolean
  }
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
    /** The network the order was priced on. Shares arrive on another one: each `received` entry names its own `chain`. */
    network: string
    payer: string
    /** The paying transaction. For shares it is on the chain the `received` entries name, not on `network`. */
    txHash: string
    /** `amountUsdc` is the order's price in dollars; when this is `stock` no USDC moved and `received` lists the shares. */
    paidWith?: CheckoutPaidWith | null
    /** What arrived. Book this, not `amountUsdc`: read it with `usdcReceived(event)` and `sharesReceived(event)`. */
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
  store: {
    /**
     * Ask the server about your own store, so your site can label its own button truthfully: say "tokenized stocks"
     * only when `stocks.offered` is true, and "we receive the shares" only when `stocks.shares` is true.
     *
     * Needs a server that has this read. An older one answers 404, or a web page with status 200 where a host
     * serves its "not found" page that way, and this throws `CheckoutError` with code `not_found` either way: then
     * nothing is known, so say nothing about stocks. A JSON answer that is not a store throws code `server`. A missing or malformed `stocks` reads as `{ offered: false, shares: false }`, never as true.
     */
    retrieve(): Promise<CheckoutStore>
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
    store: {
      retrieve: async () => {
        let raw: unknown
        try {
          raw = await call<unknown>('GET', '/api/checkout/store')
        } catch (err) {
          if (err instanceof CheckoutError && err.code === 'not_found') throw new CheckoutError('not_found', 'This server cannot describe your store yet (GET /api/checkout/store answered 404). Nothing is known about stocks: say nothing about them.', 404, err)
          // A 2xx answer that is not JSON at all is a page, not this read: some hosts serve their "not found" page with
          // status 200. It is the same case as the 404 above, and it must never read as a store.
          if (err instanceof CheckoutError && err.code === 'invalid' && typeof err.status === 'number' && err.status >= 200 && err.status < 300) {
            throw new CheckoutError('not_found', `This server cannot describe your store yet (GET /api/checkout/store answered ${err.status} with a page that is not JSON). Nothing is known about stocks: say nothing about them.`, err.status, err)
          }
          throw err
        }
        const s = raw as { name?: unknown; paused?: unknown; livemode?: unknown; stocks?: { offered?: unknown; shares?: unknown } | null }
        if (!s || typeof s !== 'object' || typeof s.name !== 'string' || typeof s.paused !== 'boolean' || typeof s.livemode !== 'boolean') throw new CheckoutError('server', 'Pantessa Checkout did not answer with a store.')
        // Strict on purpose: only a literal `true` from the server ever lets a site say "stocks".
        const offered = s.stocks?.offered === true
        return { name: s.name, paused: s.paused, livemode: s.livemode, stocks: { offered, shares: offered && s.stocks?.shares === true } }
      },
    },
  }
}

// ── Reading what arrived ──────────────────────────────────────────────────
//
// Pure, and they never throw: a webhook handler that throws is delivered again, so a helper that threw on an odd
// payload would hold up an order that IS paid. Odd input reads as "nothing", never as money.

/** What the helpers below read: an order, a verified event, or a paid event's `data`. */
export type CheckoutPaidSource = CheckoutOrder | CheckoutEvent | CheckoutPaidEvent['data'] | null | undefined

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)
const ATOMS = /^[0-9]{1,78}$/

/** The paid order inside `x`, or null when `x` is not a paid order (open, funding, processing, expired, another event, not an order at all). */
function paidOf(x: unknown): Rec | null {
  if (!isRec(x)) return null
  let d = x
  if (typeof d.type === 'string' && 'data' in d) {
    if (d.type !== CHECKOUT_PAID_EVENT || !isRec(d.data)) return null
    d = d.data
  }
  // An order carries its status. The paid event's data carries none (it is only ever sent for a paid order), so there
  // the order's id together with the time it was paid says "this is one". An id alone does not: a store's own row, a
  // pay link or the data of another event type has an id too, and none of them is a payment.
  if (d.status === undefined ? typeof d.id !== 'string' || typeof d.paidAt !== 'string' || d.paidAt === '' : d.status !== 'paid') return null
  return d
}

/**
 * True when the order was paid in shares as they are (`paidWith` is `stock`): shares arrived at your payout address
 * and NO USDC moved. Fulfil exactly as for USDC (paid is paid); record it differently.
 *
 * False for an order paid in USDC, including one whose buyer sold a tokenized stock for USDC in their own wallet
 * first. False for anything not paid: an open order, one with `funding: true`, another event type, `null`. False
 * when `paidWith` is absent (a server older than share payments is only ever paid in USDC). Never throws.
 */
export function paidInShares(x: CheckoutPaidSource): boolean {
  return paidOf(x)?.paidWith === 'stock'
}

/**
 * The shares that arrived, one entry per holding, each with `priceUsd`, `priceAsOf` and `valueUsd` present and typed.
 * `[]` unless the order was paid in shares (`paidInShares`). Do sums on `amountAtomic` (a string of digits) with
 * `BigInt` and `decimals`; `amount` is the same number as people read it.
 *
 * An entry that is not a whole priced share entry (no price, a price that is not a positive number, an amount that
 * is not digits) is DROPPED, not returned half-read and not thrown on: a handler that throws would hold up a paid
 * order. So if you must be sure nothing was dropped, compare the length with `received.length` on the order or the
 * event's `data`; `describeReceived` also says how many it could not read. A `priceAsOf` sent as milliseconds is
 * returned as an ISO time. Never throws.
 */
export function sharesReceived(x: CheckoutPaidSource): CheckoutShareReceived[] {
  const d = paidOf(x)
  if (!d || d.paidWith !== 'stock' || !Array.isArray(d.received)) return []
  const out: CheckoutShareReceived[] = []
  for (const r of d.received as unknown[]) {
    if (!isRec(r)) continue
    const asOf = typeof r.priceAsOf === 'number' && Number.isFinite(r.priceAsOf) ? new Date(r.priceAsOf) : typeof r.priceAsOf === 'string' && r.priceAsOf ? new Date(r.priceAsOf) : null
    if (!asOf || Number.isNaN(asOf.getTime())) continue
    if (typeof r.priceUsd !== 'number' || !Number.isFinite(r.priceUsd) || r.priceUsd <= 0) continue
    if (typeof r.valueUsd !== 'number' || !Number.isFinite(r.valueUsd) || r.valueUsd < 0) continue
    if (typeof r.symbol !== 'string' || !r.symbol || typeof r.token !== 'string' || typeof r.amount !== 'string' || !r.amount) continue
    if (typeof r.amountAtomic !== 'string' || !ATOMS.test(r.amountAtomic) || typeof r.decimals !== 'number' || !Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 77) continue
    const share: CheckoutShareReceived = {
      ...r,
      symbol: r.symbol,
      token: r.token,
      decimals: r.decimals,
      amountAtomic: r.amountAtomic,
      amount: r.amount,
      chain: typeof r.chain === 'string' ? r.chain : '',
      chainId: typeof r.chainId === 'number' ? r.chainId : null,
      txHash: typeof r.txHash === 'string' ? r.txHash : null,
      priceUsd: r.priceUsd,
      priceAsOf: asOf.toISOString(),
      valueUsd: r.valueUsd,
    }
    if (typeof share.minedAt !== 'string') delete share.minedAt
    if (typeof share.late !== 'boolean') delete share.late
    out.push(share)
  }
  return out
}

const centsText = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

/**
 * What the shares that arrived were worth in dollars when the server priced them, to the cent, as a decimal string
 * (`'430.00'`): the sum of `valueUsd` over `sharesReceived(x)`. `'0.00'` when no shares arrived. It is a record of
 * that moment, not what the shares are worth now, and it can be a cent or two above the order's price because each
 * holding is rounded up. Never throws.
 */
export function sharesValueUsd(x: CheckoutPaidSource): string {
  return centsText(sharesReceived(x).reduce((n, s) => n + Math.round(s.valueUsd * 100), 0))
}

/**
 * The USDC that really arrived: book this, never `amountUsdc` (which is the order's price, whatever it was paid
 * with). `{ amount: '430.00', amountAtomic: '430000000' }` for an order paid in USDC.
 * `{ amount: '0.00', amountAtomic: '0' }` when none arrived: the order was paid in shares, is not paid yet (open,
 * `funding: true`, processing, expired), or is paid in some way this version cannot read.
 *
 * Read from `received`. A paid order from a server too old to send `received` was paid its price in USDC, so there
 * (and only there, or when the server says `paidWith: 'usdc'`) `amountUsdc` is used. Never throws.
 */
export function usdcReceived(x: CheckoutPaidSource): CheckoutUsdcReceived {
  const none: CheckoutUsdcReceived = { amount: '0.00', amountAtomic: '0' }
  const d = paidOf(x)
  if (!d || d.paidWith === 'stock') return none
  let atoms: bigint | null = null
  if (Array.isArray(d.received)) {
    for (const r of d.received as unknown[]) {
      if (isRec(r) && r.symbol === 'USDC' && r.decimals === 6 && typeof r.amountAtomic === 'string' && ATOMS.test(r.amountAtomic)) atoms = (atoms ?? 0n) + BigInt(r.amountAtomic)
    }
  }
  const old = (d.paidWith === undefined || d.paidWith === null) && !Array.isArray(d.received)
  if (atoms === null && (d.paidWith === 'usdc' || old)) {
    const m = typeof d.amountUsdc === 'string' ? /^(\d{1,30})(?:\.(\d{1,6}))?$/.exec(d.amountUsdc) : null
    if (m) atoms = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'))
  }
  if (atoms === null || atoms === 0n) return none
  return { amount: `${atoms / 1_000_000n}.${(atoms % 1_000_000n).toString().padStart(6, '0').replace(/0{1,4}$/, '')}`, amountAtomic: atoms.toString() }
}

const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 40)
const shortShares = (amount: string) => (/^\d+\.\d+$/.test(amount) ? amount.replace(/0+$/, '').replace(/\.$/, '') : plain(amount))

/**
 * What arrived, in one line for a log, an email or an order page: `'430.00 USDC'`, or
 * `'1.2034 AAPL + 0.5 SPY (worth $430.00)'` for shares (the worth is what the server priced them at then).
 * `'nothing yet'` for anything not paid, an order with `funding: true` included.
 *
 * For people to read, NEVER for money maths: do not parse it. Use `usdcReceived`, `sharesReceived` and
 * `sharesValueUsd` for numbers. It is plain text: escape it like any other text before it goes into a page.
 * Share entries it could not read are counted in words (`'… + 1 holding not read (worth at least $276.78)'`); a
 * share-paid order with no list reads `'shares (not listed)'`. Never throws.
 */
export function describeReceived(x: CheckoutPaidSource): string {
  const d = paidOf(x)
  if (!d) return 'nothing yet'
  if (d.paidWith === 'stock') {
    const shares = sharesReceived(x)
    const unread = (Array.isArray(d.received) ? d.received.length : 0) - shares.length
    const parts = shares.map((s) => `${shortShares(s.amount)} ${plain(s.symbol)}`)
    if (unread > 0) parts.push(`${unread} holding${unread === 1 ? '' : 's'} not read`)
    if (parts.length === 0) return 'shares (not listed)'
    return `${parts.join(' + ')}${shares.length ? ` (worth ${unread > 0 ? 'at least ' : ''}$${sharesValueUsd(x)})` : ''}`
  }
  const usdc = usdcReceived(x)
  return usdc.amountAtomic === '0' ? 'paid, in a way this version of the SDK cannot read' : `${usdc.amount} USDC`
}

// ── Sample events, for your own tests of your own handler ─────────────────

const SAMPLE_TX = `0x${'0'.repeat(60)}fa4e`
const SAMPLE_PAYER = `0x${'0'.repeat(36)}fa4e`
const SAMPLE_AT = '2026-01-01T00:00:00.000Z'

function sampleEvent(defaultId: string, paidWith: CheckoutPaidWith, received: (txHash: string, amountUsdc: string) => CheckoutReceived[], overrides: Partial<CheckoutPaidEvent['data']>): CheckoutPaidEvent {
  const o = isRec(overrides) ? overrides : {}
  const asked = typeof o.id === 'string' && o.id ? o.id : defaultId
  const id = asked.startsWith('co_sample') ? asked : `co_sample_${asked}`
  const amountUsdc = typeof o.amountUsdc === 'string' ? o.amountUsdc : '430.00'
  const txHash = typeof o.txHash === 'string' ? o.txHash : SAMPLE_TX
  const paidAt = typeof o.paidAt === 'string' ? o.paidAt : SAMPLE_AT
  return {
    id: `evt_${id}`,
    type: CHECKOUT_PAID_EVENT,
    created: paidAt,
    data: {
      reference: 'sample-order-1',
      metadata: null,
      displayAmount: amountUsdc,
      displayCurrency: 'USD',
      network: 'eip155:8453',
      payer: SAMPLE_PAYER,
      paidWith,
      received: received(txHash, amountUsdc),
      ...o,
      id,
      amountUsdc,
      txHash,
      paidAt,
      // Always: a sample is never a payment.
      livemode: false,
    },
  }
}

/**
 * A `checkout.order.paid` event for an order paid in USDC, for YOUR OWN TESTS of YOUR OWN handler. It has the keys a
 * real event has. It is not a payment and nothing moved: the id starts `co_sample`, `livemode` is false, and the
 * transaction hash is zeros. Sign it with `signWebhookPayload` and your test secret, and post it at your handler.
 *
 * `overrides` replace fields of `data` (`reference`, `metadata`, `amountUsdc`, …). `received` follows `amountUsdc`
 * and `txHash` unless you give your own. Two things cannot be overridden, so a sample can never pass for a payment:
 * `livemode` stays false, and an `id` that does not start `co_sample` gets that prefix. The event's own id is
 * `evt_<data.id>`, as on a real event. Each call returns a new object.
 */
export function samplePaidEvent(overrides: Partial<CheckoutPaidEvent['data']> = {}): CheckoutPaidEvent {
  return sampleEvent(
    'co_sample_usdc',
    'usdc',
    (txHash, amountUsdc) => {
      const m = /^(\d{1,30})(?:\.(\d{1,6}))?$/.exec(amountUsdc)
      const atoms = m ? BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0')) : 430_000_000n
      return [{ symbol: 'USDC', token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6, amountAtomic: atoms.toString(), amount: m ? amountUsdc : '430.00', chain: 'Base', chainId: 8453, txHash }]
    },
    overrides,
  )
}

/**
 * A `checkout.order.paid` event for an order paid in shares as they are, two holdings in one transaction, for YOUR
 * OWN TESTS of YOUR OWN handler: `paidWith` is `stock`, `amountUsdc` is the order's price (`'430.00'`) and no USDC
 * moved. It has the keys a real event has. It is not a payment and nothing moved: the id starts `co_sample`,
 * `livemode` is false, the transaction hash is zeros, and the token contracts and prices are made up.
 *
 * `overrides` work as in `samplePaidEvent`. The two holdings stay worth $430.00 whatever `amountUsdc` you give: pass
 * your own `received` to change them (for example, an entry with no `priceUsd`, to see what your code does).
 */
export function sampleSharesPaidEvent(overrides: Partial<CheckoutPaidEvent['data']> = {}): CheckoutPaidEvent {
  const share = (symbol: string, n: string, amountAtomic: string, amount: string, priceUsd: number, valueUsd: number, txHash: string): CheckoutReceived => ({ symbol, token: `0x${'0'.repeat(38)}${n}`, decimals: 18, amountAtomic, amount, chain: 'Robinhood Chain', chainId: 4663, txHash, priceUsd, priceAsOf: SAMPLE_AT, valueUsd, minedAt: SAMPLE_AT })
  return sampleEvent(
    'co_sample_shares',
    'stock',
    (txHash) => [share('AAPL', 'a1', '1203400000000004211', '1.2034', 230, 276.78, txHash), share('SPY', 'a2', '500000000000001877', '0.5000', 306.44, 153.22, txHash)],
    overrides,
  )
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
 *   onPaid: async (event) => {
 *     // A sample event is not a payment: its order id starts co_sample. Answer 200; ship nothing, record nothing.
 *     if (event.data.id.startsWith('co_sample')) return
 *     await fulfilOnce(event.id, event.data.reference)
 *   },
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
 *   onPaid: async (event) => { // checkout.order.paid only
 *     // A sample event is not a payment: its order id starts co_sample. Answer 200; ship nothing, record nothing.
 *     if (event.data.id.startsWith('co_sample')) return
 *     await fulfilOnce(event.id, event.data.reference)
 *   },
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
