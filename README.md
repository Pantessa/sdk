# pantessa

> **Renamed from `yeetful`.** Yeetful is now Pantessa. `npm i pantessa && npm rm yeetful`,
> swap the import specifier, and you're done — every renamed export keeps its old
> name as a deprecated alias. The `yeetful` package lives on as a thin re-export
> and will not get further fixes; upgrading also gets you the hosted defaults on
> the current domain and an embed origin check that survives the redirect.

**Spend-controlled [x402](https://www.x402.org) for AI agents.** Give an agent an *expense account* — an allowlist of endpoints plus per-call / per-day budgets — and let it pay any x402 service with no API keys. Enforcement is local and instant; every call emits a receipt. Built for [Pantessa](https://www.pantessa.com), MIT-licensed, works anywhere TypeScript does.

```bash
npm install pantessa viem
```

## Agent expense account

Wrap your agent's calls in one grant-aware `pay()`. It refuses anything off the allowlist or over budget **before** signing a payment — your guardrail against runaway loops, bugs, and prompt-injected tool calls.

```ts
import { pantessa, GrantError } from 'pantessa/agent'
import { createWalletClient, http } from 'viem'
import { base } from 'viem/chains'
import { privateKeyToAccount } from 'viem/accounts'

const wallet = createWalletClient({
  account: privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`),
  chain: base,
  transport: http(),
})

const pay = pantessa({
  wallet,
  grant: {
    allow: ['tripadvisor.x402.paysponge.com', 'anthropic.yeetful.com'],
    perCallUsd: 0.05,
    perDayUsd: 2,
    expiresAt: '2026-12-31',
  },
  onReceipt: (r) => console.log(r.host, `$${r.amountUsd}`, r.txHash ?? r.note),
})

try {
  const res = await pay('https://tripadvisor.x402.paysponge.com/api/v1/location/search?searchQuery=tokyo')
  console.log(await res.json())
  console.log(`spent today: $${pay.spentTodayUsd()} / left: $${pay.remainingTodayUsd()}`)
} catch (e) {
  // GrantError.code: NOT_ALLOWED | OVER_PER_CALL | BUDGET_EXCEEDED | EXPIRED | REVOKED
  //   | OVER_AGENT_BUDGET | OVER_ORG_BUDGET | AGENT_PAUSED | ACCOUNT_FROZEN
  if (e instanceof GrantError) console.error(`blocked: ${e.code}`)
}
```

One grant authorizes **many** endpoints (the allowlist). Use `onReceipt` to stream the audit trail to your dashboard or the Pantessa control plane.

### Hosted-ledger sync

Mirror a grant you created at [pantessa.com](https://www.pantessa.com) and pass an API key (minted on the dashboard) — every receipt then syncs to your hosted ledger, so budgets and the audit feed include this agent's calls:

```ts
const pay = pantessa({
  wallet,
  grant: { id: 'your-grant-id', allow: [...], perCallUsd: 0.05, perDayUsd: 2 },
  apiKey: process.env.PANTESSA_API_KEY, // yf_…
})
// …
await pay.flushLedger() // before a short-lived script exits
```

Sync is best-effort and never blocks or fails a payment; denials are synced too (`ok: false` with the violation code).

> **`ledgerUrl` must be the canonical origin** (currently `https://www.pantessa.com`): `fetch` silently drops the `Authorization` header when it follows a cross-origin redirect such as apex → www. If sync or the policy fetch fails after a redirect, the `onEvent` log names the origin to use.

### Per-key agent budgets

On pantessa.com an agent **is** an API key — the dashboard's Agents tab gives each key a per-day USD budget and a spent-today meter. When you pass `apiKey`, the SDK fetches the key's policy (`GET /api/agent/policy`) before the first payment and **refuses to pay** once the key is over budget, or when a call's quoted price would exceed what's left today:

```ts
const pay = pantessa({ wallet, grant: { id: 'your-grant-id', ... }, apiKey: process.env.PANTESSA_API_KEY })

console.log(pay.agentBudget()) // { keyId, label, perDayUsd, spentTodayUsd, remainingTodayUsd, overBudget }
// over budget → pay() throws GrantError('OVER_AGENT_BUDGET') and syncs the
// denial receipt, so the refusal shows up in the dashboard audit trail.
```

Budgets are **advisory at the rails** — the agent pays from its own wallet, so this local refusal is the enforcement point. The snapshot stays fresh opportunistically: receipt-sync responses echo the updated budget, `flushLedger()` re-fetches the policy (picking up mid-run dashboard edits), and settled-but-unsynced spend is counted locally in between. If the policy can't be fetched at all, payments proceed under the grant alone.

> **Local vs. hard enforcement.** This SDK enforces the grant in-process — ideal for governing *your own* agents (runaway loops, bugs, injected tool calls). For adversarial guarantees, back the grant with an on-chain Coinbase **Spend Permission** so the wallet contract caps spend regardless of the SDK.

### Org budgets & remote pause (0.5)

If the key belongs to an **organization** on pantessa.com, the same `apiKey` flow adds two more controls — fetched from the policy, refreshed on every sync echo, and enforced locally just like the per-key budget:

- **Two-level budget.** The org has a daily USD cap *above* each key's own budget — summed across all the org's agents. A call that would breach it throws `GrantError('OVER_ORG_BUDGET')`. Over **either** level stops the payment.
- **Remote kill switch.** An admin can freeze a single agent (`AGENT_PAUSED`) or the whole expense account (`ACCOUNT_FROZEN`) from the dashboard. The SDK halts **all** payments while frozen — a hard stop above any budget arithmetic — and resumes automatically on the next policy refresh once unfrozen.

```ts
const pay = pantessa({ wallet, grant: { id: 'your-org-grant-id', ... }, apiKey: process.env.PANTESSA_API_KEY })

pay.orgBudget() // { id, name, perDayUsd, spentTodayUsd, overBudget } | null (null for personal keys)
pay.status()    // { halted, haltReason: 'AGENT_PAUSED' | 'ACCOUNT_FROZEN' | null }

// org over its cap   → GrantError('OVER_ORG_BUDGET')
// agent/account paused → GrantError('AGENT_PAUSED' | 'ACCOUNT_FROZEN'), before any network call
```

Same honesty as budgets: pause is advisory at the rails for SDK agents paying their own wallet (this local refusal is the enforcement); the chats Pantessa itself executes are hard-stopped server-side, and on-chain hard stops arrive with Spend Permissions.

---

## Low-level x402 primitives

The agent wrapper is built on a full x402 toolkit you can use directly:

```ts
// Server — gate a route for 1¢ USDC
import { withPayment } from 'pantessa/next'

export const GET = withPayment(
  { price: '0.01', recipient: '0xYourAddress', network: 'base' },
  async () => Response.json({ secret: 'gm' })
)
```

```ts
// Client — auto-pay when a server returns 402 (no grant enforcement)
import { createPaymentClient } from 'pantessa/client'

const pay = createPaymentClient({ wallet })
const res = await pay('https://api.example.com/premium')
console.log(await res.json()) // → { secret: 'gm' }
```

---

## Why x402?

x402 is a reborn HTTP `402 Payment Required` — a protocol where servers quote a price, clients sign a stablecoin authorization, and a facilitator settles on-chain. No accounts, no Stripe dashboards, no webhook retries. Works on EVM chains today (USDC on Base, Optimism, Arbitrum, Polygon, Ethereum).

**You get:**
- Per-request pricing for any API — LLM calls, data feeds, premium endpoints, MCP tools.
- One-sentence paywalls for agents: an LLM with a wallet can now pay for what it uses.
- Instant settlement on L2 — no chargebacks, no holds, no 30-day payout delay.

---

## Install

```bash
npm install pantessa viem
# or
pnpm add pantessa viem
# or
yarn add pantessa viem
```

`viem` is a peer dependency so the SDK stays light and stays in sync with whatever viem version your app already uses.

---

## Quickstart

### Server: gate a route

#### Next.js (App Router)

```ts
// app/api/premium/route.ts
import { withPayment } from 'pantessa/next'

export const GET = withPayment(
  {
    price: '0.01',                        // USD
    recipient: '0xYourWalletAddress',     // gets paid
    network: 'base',                      // or ['base', 'optimism']
    description: 'Premium GM endpoint',
  },
  async (req) => {
    return Response.json({ message: 'gm, thanks for the cent' })
  }
)
```

#### Express

```ts
import express from 'express'
import { paymentRequired } from 'pantessa/express'

const app = express()

app.get(
  '/premium',
  paymentRequired({
    price: '0.01',
    recipient: '0xYourWalletAddress',
    network: 'base',
  }),
  (req, res) => {
    res.json({ message: 'gm', payer: req.x402?.payer })
  }
)

app.listen(3000)
```

#### Anywhere else (Hono, Bun, Cloudflare Workers, raw Node)

Use the runtime-agnostic `gate()` helper. Give it a standard `Request`, get back either a 402 `Response` or a `settle()` handle.

```ts
import { gate } from 'pantessa/server'

export default {
  async fetch(request: Request) {
    const result = await gate(request, {
      price: '0.01',
      recipient: '0xYourWalletAddress',
      network: 'base',
    })

    if (result.type === 'paymentRequired') return result.response

    // …do the paid work…
    const body = Response.json({ message: 'gm' })

    const { header } = await result.settle()
    body.headers.set('X-PAYMENT-RESPONSE', header)
    return body
  },
}
```

### Server: track earnings on your dashboard

Claimed your MCP on [pantessa.com](https://www.pantessa.com)? Report each paid call so your earnings — total, last 30 days, calls served, paying agents — show up on your dashboard. `reportUsage()` is **fire-and-forget**: it never throws and never blocks, so call it after `settle()` and don't await it on the hot path (on serverless, hand it to `ctx.waitUntil(...)`).

```ts
import { gate, reportUsage } from 'pantessa/server'

const { payer, settle } = /* …from gate() … */
const { header, result } = await settle()

// non-blocking — do NOT await on the request's critical path
reportUsage({
  apiKey: process.env.PANTESSA_API_KEY!, // a yf_… key from dashboard/keys
  mcp: 'your-server-slug',              // your slug on pantessa.com/servers/<slug>
  amountUsd: 0.01,
  payer,
  tool: 'list_proposals',
  network: 'base',
})
```

Full walk-through: [pantessa.com/docs/earn](https://www.pantessa.com/docs/earn).

### Client: auto-pay

```ts
import { createPaymentClient } from 'pantessa/client'

const pay = createPaymentClient({
  wallet,                           // any viem WalletClient
  maxAmountAtomic: 1_000_000n,      // cap: 1 USDC per call
  allowedNetworks: ['base'],        // only pay on Base
  onPaymentRequired: async (req) => {
    console.log(`Pay ${req.maxAmountRequired} to ${req.payTo}?`)
    return true                     // return false to cancel
  },
})

// Use exactly like fetch.
const res = await pay('https://api.example.com/premium')
```

---

## Configuration

### `RouteGateOptions` — server

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `price` | `string \| number` | **required** | USD amount, e.g. `'0.01'`. Converted to USDC atomic units. |
| `recipient` | `Address` | **required** | Address that receives the payment. |
| `network` | `X402Network \| X402Network[]` | `'base'` | Networks you'll accept. Multi-chain = multi-item discovery. |
| `asset` | `Address` | USDC for network | Override to use a different ERC-20. |
| `description` | `string` | — | Shown to the paying client. |
| `maxTimeoutSeconds` | `number` | `600` | Validity window of the signed authorization. |
| `facilitator` | `FacilitatorConfig \| false` | hosted facilitator | Pass `false` to skip on-chain settlement (testing only). |

Supported networks: `base`, `base-sepolia`, `ethereum`, `optimism`, `arbitrum`, `polygon`.

### `ClientOptions` — client

| Option | Type | Notes |
| --- | --- | --- |
| `wallet` | `WalletClient` | Any viem wallet capable of signing EIP-712 typed data. |
| `maxAmountAtomic` | `bigint` | Reject requirements above this cap — safety belt. |
| `allowedNetworks` | `X402Network[]` | Only pay on these networks. |
| `onPaymentRequired` | `(req) => boolean \| Promise<boolean>` | Approval hook; return `false` to cancel. |
| `fetch` | `typeof fetch` | Override the underlying fetch (e.g. for timeouts). |

---

## How it works

1. **Client requests** a paid resource normally.
2. **Server** responds with `402 Payment Required` and a JSON body listing acceptable requirements (network, asset, amount, recipient).
3. **Client** picks the cheapest requirement, signs an [EIP-3009 `TransferWithAuthorization`](https://eips.ethereum.org/EIPS/eip-3009) with the user's wallet, and retries the request with an `X-PAYMENT` header (base64 JSON).
4. **Server** hands the signed payload to a facilitator which `verify`s the signature and `settle`s the transfer on-chain.
5. **Server** runs the handler and returns the response with an `X-PAYMENT-RESPONSE` header containing the transaction hash.

The signing is gasless for the payer — the facilitator broadcasts the transfer and picks up gas.

---

## Facilitators

By default the SDK uses the hosted facilitator at `https://facilitator.yeetful.com`. Override it anywhere you configure the server:

```ts
withPayment(
  {
    price: '0.01',
    recipient: '0xYourAddress',
    facilitator: {
      url: 'https://your-facilitator.example.com',
      authHeader: 'Bearer your-token',
    },
  },
  handler,
)
```

Pass `facilitator: false` to skip verification and settlement entirely — only useful for local testing.

---

## Advanced

### Accept multiple networks

```ts
withPayment(
  {
    price: '0.01',
    recipient: '0xYourAddress',
    network: ['base', 'optimism', 'arbitrum'],
  },
  handler,
)
```

Clients automatically pick the cheapest network they're configured to use.

### Sign a payment manually

```ts
import { signPayment } from 'pantessa/client'

const payment = await signPayment(wallet, {
  scheme: 'exact',
  network: 'base',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC
  maxAmountRequired: '10000', // 0.01 USDC
  payTo: '0xRecipient',
})
```

### Use with AI agents / MCP tools

x402 is a natural fit for agent tooling — drop `withPayment` in front of any MCP tool endpoint and agents with wallets can pay per-call. This SDK is what powers paid tools on [Pantessa](https://www.pantessa.com).

---

## Take a payment on your site

`pantessa/checkout`: your server makes an order, the buyer pays on Pantessa's
pay page from their own wallet, and the money goes **straight to your payout
address** (set signed in on [pantessa.com/dashboard/checkout](https://www.pantessa.com/dashboard/checkout)).
Pantessa never holds it.

```ts
import { createCheckout, nextWebhookHandler } from 'pantessa/checkout'

const checkout = createCheckout({ apiKey: process.env.PANTESSA_API_KEY! }) // yf_…, server side only
const order = await checkout.orders.create({ amount: '120.00', currency: 'EUR', reference: 'booking-481', successUrl: 'https://shop.example/thanks' })
// redirect the buyer to order.url

// app/api/pantessa/webhook/route.ts: reads the RAW body, verifies, and calls onPaid for a paid order ONLY
export const POST = nextWebhookHandler({
  secret: process.env.PANTESSA_WEBHOOK_SECRET,
  onPaid: async (event) => {
    // A sample event is not a payment: its order id starts co_sample. Answer 200; ship nothing, record nothing.
    if (event.data.id.startsWith('co_sample')) return
    await fulfil(event.id, event.data.reference)
  },
})
```

Express: `app.post('/pantessa/webhook', express.raw({ type: 'application/json' }), expressWebhookHandler({ secret, onPaid }))`,
before `express.json()`. Every other verified event (a test event, a new type) is answered 200 and never reaches `onPaid`. A webhook is retried with the same `event.id`: handle each id once. On your thank-you page,
`checkout.orders.retrieve(id)` is the truth, never the redirect alone. Full guide: [pantessa.com/checkout/install.md](https://www.pantessa.com/checkout/install.md).

### Paid in tokenized stocks

A buyer who holds tokenized stocks on Robinhood Chain can pay an order in one
of two ways. They are different in your records, so keep them apart. (The
helpers below need `pantessa` 1.4.0 or later.)

| | Sold for USDC in the buyer's own wallet | Shares as they are |
|---|---|---|
| Who switches it on | Nobody in your store. The server offers it or it does not. | Your store opts in: "Accept stock tokens as they are" on [pantessa.com/dashboard/checkout](https://www.pantessa.com/dashboard/checkout). |
| What the buyer does | Sells just enough of a holding for USDC, in their own wallet, then pays as usual. | Sends the shares themselves: one holding, or up to four together in one transaction. Nothing is sold. |
| What the buyer needs | The tokens in their own wallet, and a few cents of ETH on Robinhood Chain for the sale's transactions. | The tokens in their own wallet, and a few cents of ETH on Robinhood Chain for the transfer. |
| What you receive | USDC on Base, at your payout address. | The shares, at the same payout address, on Robinhood Chain. No USDC. |
| `paidWith` | `usdc` | `stock` |
| `received` | One USDC entry. | One entry per holding, each with `priceUsd`, `priceAsOf` and `valueUsd`. |

Pantessa never holds the money or the shares: they go from the buyer's wallet
to your payout address. Both ways need a little ETH on Robinhood Chain in the
buyer's wallet: a few cents, and under a dollar is plenty. A buyer without it
can still pay with USDC.

Four rules cover it:

1. **Fulfil the same way.** Paid is paid: `status: 'paid'` on the order, or
   the `checkout.order.paid` event. Ship the goods either way.
2. **`funding: true` is not paid.** It means the buyer is selling holdings for
   USDC in their own wallet. The status stays `open`, and the order may still
   never be paid. Keep holding stock for it; do not ship.
3. **Record what arrived, not the price.** `amountUsdc` is the order's price in
   dollars on every order. When shares arrived, no USDC moved. Read `received`
   with the helpers below, and do sums on `amountAtomic` (a string of digits)
   with `BigInt`, never on floats.
4. **Fulfil only an order your own system made.** Look the order's `id` (or
   your `reference`) up in your own records before you ship. `livemode` is not
   that check: it marks an order made in a test run or on a test server, and
   no more.

#### Ask your store what it takes

Your site knows its own button; only the server knows what your store takes.
Ask, and say only what is true:

```ts
const store = await checkout.store.retrieve()
// { name: 'Sunset Deck', paused: false, livemode: true, stocks: { offered: true, shares: false } }

const label = store.stocks.shares
  ? 'Pay with USDC or tokenized stocks (we receive the shares)'
  : store.stocks.offered
    ? 'Pay with USDC or tokenized stocks'
    : 'Pay with USDC'
```

- `stocks.offered`: this server lets a buyer pay from tokenized stocks at all.
  The buyer sells for USDC in their own wallet; you receive USDC.
- `stocks.shares`: your store receives shares as they are (it opted in, and the
  server offers it).

`store.retrieve()` needs a server that has this read. One that does not
answers 404, or a web page in place of JSON, and either way the call throws
`CheckoutError` with `code: 'not_found'`. Then nothing is known: say nothing
about stocks. The other errors are the ones
`orders` gives (`auth`, `unavailable`, `network`). The answer never holds your
payout address, a key or a secret. It is one small read: keep the answer for a
minute or so instead of asking on every page view.

#### A handler that branches on `paidInShares`

```ts
// lib/record-arrival.ts: write down what ARRIVED for a paid order. Your tests call this one directly.
import { paidInShares, sharesReceived, usdcReceived, type CheckoutPaidEvent } from 'pantessa/checkout'

export async function recordArrival(event: CheckoutPaidEvent): Promise<void> {
  const order = event.data
  if (paidInShares(event)) {
    // Shares arrived at your payout address on Robinhood Chain. No USDC moved.
    for (const share of sharesReceived(event)) {
      await books.addShares({
        order: order.id,
        symbol: share.symbol,
        token: share.token, // the token contract
        amountAtomic: share.amountAtomic, // digits; divide by 10 ** share.decimals
        decimals: share.decimals,
        priceUsd: share.priceUsd, // the price the server read when it priced the payment
        priceAsOf: share.priceAsOf,
        valueUsd: share.valueUsd, // what they were worth at that price; it moves with the market afterwards
        txHash: share.txHash,
      })
    }
  } else {
    // USDC arrived: the buyer paid USDC, or sold something for USDC first.
    await books.addUsdc({ order: order.id, amountAtomic: usdcReceived(event).amountAtomic, txHash: order.txHash })
  }
}
```

```ts
// app/api/pantessa/webhook/route.ts
import { describeReceived, nextWebhookHandler } from 'pantessa/checkout'
import { recordArrival } from '@/lib/record-arrival'

export const POST = nextWebhookHandler({
  secret: process.env.PANTESSA_WEBHOOK_SECRET,
  onPaid: async (event) => {
    const order = event.data
    // A sample event is not a payment: its order id starts co_sample. Answer 200; ship nothing, record nothing.
    if (order.id.startsWith('co_sample')) return
    if (await alreadyHandled(event.id)) return // a delivery is retried with the same id

    await recordArrival(event)
    await fulfil(order.id, order.reference) // the same either way; it ships only an order your own records know
    console.log(`order ${order.id} paid: ${describeReceived(event)}`)
    // "… paid: 430.00 USDC"  or  "… paid: 1.2034 AAPL + 0.5 SPY (worth $430.00)"
  },
})
```

The same helpers read an order from `checkout.orders.retrieve(id)`:
`describeReceived(order)` says `'nothing yet'` until it is paid, an order with
`funding: true` included.

What each helper does with input it did not expect, so you do not have to
guess. None of them throws: a handler that throws is delivered again, and that
would hold up an order that is paid.

- `paidInShares(x)` is true only when `paidWith` is `stock` on a paid order.
  A server too old to send `paidWith` is only ever paid in USDC: false.
- `sharesReceived(x)` returns only whole entries, with `priceUsd`, `priceAsOf`
  and `valueUsd` present and typed. An entry without them is dropped, not
  returned half-read. To be sure none was dropped, compare its length with
  `event.data.received.length`.
- `usdcReceived(x)` is `{ amount: '0.00', amountAtomic: '0' }` for an order
  paid in shares or not paid. Book this, never `amountUsdc`.
- `describeReceived(x)` is one line for a log or an email. Never parse it and
  never do sums on it. It is plain text: escape it before it goes into a page.
- `sharesValueUsd(x)` is what the shares were worth when the server priced
  them, as a decimal string. It is a record of that moment, not of now.

#### Test your handler

`samplePaidEvent()` and `sampleSharesPaidEvent()` return an event with the
keys a real one has. Hand one to your recording code, and post one, signed
with your test secret, at your own handler:

```ts
import { expect, it } from 'vitest'
import { samplePaidEvent, sampleSharesPaidEvent, signWebhookPayload } from 'pantessa/checkout'
import { recordArrival } from '@/lib/record-arrival'
import { POST } from './route'

it('books shares, and no USDC, for an order paid in shares', async () => {
  const event = sampleSharesPaidEvent()
  await recordArrival(event)
  expect(await books.sharesFor(event.data.id)).toHaveLength(2) // two holdings
  expect(await books.usdcFor(event.data.id)).toBe(0n) // the price was 430.00; no USDC arrived
})

it('books USDC for an order paid in USDC', async () => {
  const event = samplePaidEvent({ amountUsdc: '120.00' })
  await recordArrival(event)
  expect(await books.usdcFor(event.data.id)).toBe(120_000_000n)
})

it('the handler verifies a signed sample, answers 200, and ships and records nothing for it', async () => {
  const event = sampleSharesPaidEvent({ id: 'co_sample_handler' })
  const body = JSON.stringify(event)
  const signature = await signWebhookPayload(body, process.env.PANTESSA_WEBHOOK_SECRET!, Math.floor(Date.now() / 1000))
  const res = await POST(new Request('https://shop.example/api/pantessa/webhook', { method: 'POST', body, headers: { 'x-pantessa-signature': signature } }))
  expect(res.status).toBe(200)
  expect(await books.sharesFor(event.data.id)).toHaveLength(0)
})
```

A sample is for your own tests of your own code. It is not a payment and
nothing moved: its id starts `co_sample`, its transaction hash is made up
(zeros that end `fa4e`), and the share tokens and prices in it are made up.
`orders.retrieve` does not know it and throws `not_found`. Tell a sample by
its id, as the handler above does, and skip it before you ship or record
anything: a signed sample posted at a deployed handler must do nothing. Do
not use `livemode` for that. It marks an order made in a test run or on a
test server, and it is not a test for "no payment arrived". The samples test
your code; they do not show a buyer paying. A runnable store that does all of the above in one file
is in [`examples/checkout-stocks`](https://github.com/Pantessa/sdk/tree/main/examples/checkout-stocks).

What is not here: there is no sandbox for share payments and there are no
test shares, so the only way to see a real one is a real order, paid with real
shares. Pantessa does not sell shares for your store. A store that
wants USDC only does not opt in, and a buyer who holds tokenized stocks sells
them for USDC in their own wallet. Giving up shares to pay can be a taxable
event for the buyer, and a store should ask its own accountant how to record
shares it receives.

---

## Drive a job with your own signer

`pantessa/desk` is the other half of the agent story: not "pay for a call", but
**"hand me a signer and it gets done."**

Pantessa's [agent desk](https://www.pantessa.com/docs/desk) compiles a plain
sentence into a guarded, multi-leg **job** owned by the wallet that will sign
it. Deterministic builders write every transaction — no model writes calldata —
each leg is guard-checked fail-closed and spend-policy gated at build *and* at
submit, and the wait legs between them verify arrival on-chain before the next
leg is built. **Round-trip across every settlement boundary, batched within
one.** Pantessa never holds your key.

```ts
import { openAndExecute, driveJob } from 'pantessa/desk'
import { privateKeyToAccount } from 'viem/accounts'

const signer = privateKeyToAccount(process.env.AGENT_KEY as `0x${string}`)
const base = 'https://www.pantessa.com'

// 1. Open an intent, take a funding route if the wallet is short, consent.
const { jobId, token, steps } = await openAndExecute({
  base,
  ask: 'Fund Hyperliquid with $15 from Base, then 2x long $12 of HYPE',
  signer,
  agentKey: process.env.DESK_KEY!,   // your desk identity
  agent: 'my-agent',                 // the byline on your track record
})

// 2. Drive it. One call signs every leg the runner offers, in order.
const out = await driveJob({
  base, jobId, token, signer,
  rpc: { 8453: process.env.BASE_RPC! },        // your provider (recommended)
  onLeg: (leg) => console.log(`leg ${leg.seq} · ${leg.kind} · ${leg.summary}`),
  onDone: (seq, r) => console.log(`  ✓ ${r.txHash ?? r.detail}`),
})
console.log(out.status) // 'done' | 'failed' | 'canceled'
```

**Try it without signing anything.** `dryRun: true` classifies each leg and
returns before the first broadcast — and if the wallet can't fund a leg, it
comes back with the guard's own sentence instead of spinning:

```ts
const dry = await driveJob({ base, jobId, token, signer, dryRun: true })
dry.legs      // [{ seq: 0, kind: 'txChain', chainId: 8453, summary: 'Swap 1 USDC → ~0.000366 ETH …' }]
dry.withheld  // { seq: 0, reason: 'Nothing to sign yet: this would spend 1 USDC on Base and the wallet holds 0 …' }
```

### What a leg can be

`driveJob` handles every shape the runner offers, so you don't have to:

| `leg.kind` | What it is | What the loop does |
| --- | --- | --- |
| `tx` | one EVM transaction | sign → broadcast → wait for a **successful** receipt → complete with the hash |
| `txChain` | N transactions in order (approve → swap) | runs them in order, re-quoting any step that carries a `refresh` recipe right before it is signed; completes with the last hash |
| `hlAction` | a Hyperliquid L1 action | signs the typed data **verbatim** and submits it through the relay (a one-time builder-fee cap and a leverage pre-step are signed first when the build carries them) |
| `hlBatch` | several L1 actions inside one settlement boundary | signs **every member in one pass**, then submits them in order; a member that fails stops the batch and its partial result is still posted, so the runner re-offers from exactly there |
| `order` | a non-Hyperliquid EIP-712 order (CoW, Seaport) | **refused by name** — it has its own submit endpoint and prerequisites, so this loop will not guess at it |
| `wait` | a settlement wait | left to the runner, which verifies arrival on-chain; the loop polls |

Anything else fails **closed** with a named `DeskError` rather than guessing at
a signature. Every failure this module raises is a `DeskError` with a `code`
(`http`, `desk-refused`, `unsupported-leg`, `no-rpc`, `broadcast`, `withheld`,
`stale`, `max-legs`, …) — a raw `fetch` error never escapes.

### Notes that matter

- **Bring your own RPC.** `DEFAULT_RPC` holds each chain's own public endpoint
  as a convenience, deliberately never publicnode (its free tier refuses
  `eth_getTransactionReceipt`, and this loop polls receipts). Pass `rpc` in
  production; Robinhood Chain's public RPC rate-limits per IP.
- **A Hyperliquid nonce stays signable for 90 seconds** (`HL_NONCE_LIFE_MS`),
  and a batch shares the clock of its earliest member. A build whose window has
  lapsed is **rebuilt, never re-signed**: the loop asks the runner for a fresh
  one (`POST /api/jobs/{id}/retry`) and picks the new build up on the next poll.
- **Completion is advancement, not proof.** The runner re-verifies on-chain, so
  a result the chain disagrees with fails the job closed one leg later. The
  loop never posts a completion for a reverted transaction.
- `openAndExecute` needs a **sequenced** ask (fund → wait → act). A single-step
  ask is refused by name — use the sign-link path (`broker_handoff`) for those.
- **Cadence follows the wire.** Left alone, the loop polls every
  `BUILD_RETRY_MS` while a leg builds and every `SETTLE_RETRY_MS` while one
  settles; pass `pollMs` to force your own. `headers` are stamped on every call
  it makes (the Jobs API, the re-quote route, the relay) — that is where a
  drill puts `x-yf-internal-run`.
- The consent `openAndExecute` signs is a plain `personal_sign` over one
  readable sentence, carrying an `Issued at:` line the desk checks both ways
  (ten minutes). It costs no gas and moves nothing by itself; every leg still
  needs this wallet's own signature. The text is **byte-exact** with the
  desk's own — it rebuilds the text from the `issued_at` you send and recovers
  the signer from it, so there is deliberately **no fallback spelling**: drift
  fails loudly rather than costing a silent extra signature.
- **`agentKey` is required.** The agent-signed path has no human in the loop,
  so `broker_execute` takes the same desk identity `broker_open` was given and
  compares it timing-safe.
- **Completions carry only the nine keys the runner names**
  (`DESK_LEG_RESULT_KEYS`, the same list in the same order as the desk's own)
  and a lowercase 64-hex hash; an oversized venue response is dropped rather
  than breaching the runner's 8 KiB cap. The runner refuses an unnamed key
  rather than reshaping it. A Hyperliquid leg reports the venue's own `status`
  and `fill` under their own keys, not buried in `orderResponse`; a `txChain`
  leg reports every hash with the runner's own per-transaction label.
- **The types are a mirror.** `DeskLegKind`, `DeskLegView`, `DeskLegResult`,
  `DeskNext`, `legViewOf` and `deskNextOf` are line-for-line copies of
  `lib/desk-wire.ts` in the Pantessa app, and the app's harness pins the two in
  sync — so what this SDK calls a leg is exactly what the desk calls one.


---

## Embed the chat

`pantessa/embed` drops the Pantessa chat into any webpage as an iframe — zero
dependencies, framework-agnostic, browser-only (it never imports viem or the
payment stack). Scope it to up to 4 MCPs with `mcps`, or float it as a
bottom-right bubble with `mode: 'bubble'`.

Plain script tag:

```html
<div id="pantessa-chat" style="height: 560px"></div>
<script type="module">
  import { mountPantessaChat } from 'https://esm.sh/pantessa/embed'

  const chat = mountPantessaChat({
    container: '#pantessa-chat',        // element or selector (inline mode)
    mcps: ['uniswap-free'],            // scope the chat to these MCPs (≤4)
    wallet: 'auto',                    // bridge window.ethereum into the chat (the default)
    theme: 'dark',
    onEvent: (name, data) => console.log('pantessa event', name, data),
  })
  // later: chat.sendPrompt('…') · chat.destroy()
</script>
```

**The host-wallet bridge** (`wallet`, new in 0.9): the SDK relays the host
page's EIP-1193 provider into the iframe over `postMessage`, so the embedded
chat can request accounts, read balances, and pop the user's own wallet for
signatures — no separate connect flow inside the embed. The host page already
holds that provider, so the bridge grants the embed the same dapp-level access
the host has, nothing more: every signature/transaction still opens the USER's
wallet UI for approval, relayed reads are restricted to a strict method
allowlist, and no private key material ever crosses the frame. `'auto'`
(default) uses `window.ethereum` when present; pass a provider (e.g. from
wagmi) or `false` to turn the bridge off. `setAddress` remains for
context-only hosts that just want to tell the chat which address to talk
about without wiring a wallet.

React (your own trading UI), mounting in a `useEffect` and syncing the
connected account:

```tsx
import { useEffect, useRef } from 'react'
import { mountPantessaChat, type PantessaChatHandle } from 'pantessa/embed'

function PantessaChat({ address }: { address?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const chat = useRef<PantessaChatHandle | null>(null)

  useEffect(() => {
    chat.current = mountPantessaChat({
      container: ref.current!,
      mcps: ['cow-swap'],
      address,               // initial context goes in the URL
      theme: 'dark',
    })
    return () => chat.current?.destroy()
  }, []) // mount once

  useEffect(() => {
    chat.current?.setAddress(address ?? null) // queued until the embed is ready
  }, [address])

  return <div ref={ref} style={{ height: 560 }} />
}
```

Users usually pick a wallet *after* the chat is on screen, and `wallet` is
captured at mount. Hand the SDK a provider that survives that — a small
EIP-1193 facade that forwards `request` to whichever wallet is selected and
emits `accountsChanged` / `chainChanged` itself when the selection changes —
rather than remounting (a remount drops the conversation). The
[robinhood-desk example](https://github.com/Pantessa/agent-examples/tree/main/agents/robinhood-desk)
does exactly this (EIP-6963 discovery included) and is a complete host app:
holdings read from the chain, every button a `sendPrompt`, an activity log
built from the `onEvent` stream, a real CSP, and a jsdom test of the wire.

`onEvent(name, data)` receives `turn` once per chat turn —
`{ outcome, artifact?, valueUsd?, txUrl?, chainId? }`, outcomes `answered ·
tx-built · signed · settled · clarify · refused · credit-gate · error` — and
`order-signed` when a CoW / Hyperliquid order signs. Enough for a host-side
funnel without touching the chat's internals.

`mountPantessaChat(options)` returns a handle: `{ iframe, setAddress, setTheme,
sendPrompt, open, close, destroy }`. `open`/`close` drive the bubble panel
(no-ops inline); `sendPrompt(text)` injects a prompt as the user's message —
wire it to host CTAs like an "ask about this order" button (pass
`{ submit: false }` to only prefill the input); `destroy` removes all DOM
nodes and listeners. Security: the parent only accepts `postMessage` events
from the embed origin with `source: 'yeetful-embed'`, and always posts back
with an explicit `targetOrigin` (never `'*'`).

---

## API reference

### `pantessa/server`

- `gate(request, options)` — runtime-agnostic. Returns `{ type: 'paymentRequired', response }` or `{ type: 'ok', payer, settle }`.
- `reportUsage(options)` — fire-and-forget earn-side receipt to your Pantessa dashboard. Never throws; resolves `true` on a 2xx.
- `Facilitator` — thin wrapper around verify/settle HTTP endpoints.
- `DEFAULT_FACILITATOR_URL` — the hosted facilitator URL.
- `DEFAULT_RECEIPTS_URL` — the hosted earn-side ingestion URL.

### `pantessa/next`

- `withPayment(options, handler)` — wraps a Next.js route handler.

### `pantessa/express`

- `paymentRequired(options)` — returns an Express `RequestHandler`. Sets `req.x402.payer` after successful verification.

### `pantessa/client`

- `createPaymentClient(options)` — returns a `fetch`-compatible function that handles 402s automatically.
- `signPayment(wallet, requirement)` — sign a payment payload by hand.
- `PaymentError` — thrown when the client declines to pay.

### `pantessa/embed`

- `mountPantessaChat(options)` — mounts the Pantessa chat iframe (inline or bubble); returns a `PantessaChatHandle` (`setAddress` / `setTheme` / `sendPrompt` / `open` / `close` / `destroy`). Browser-only, zero deps. `options.wallet: 'auto' | Eip1193Provider | false` (default `'auto'`) bridges the host page's wallet provider into the chat — allowlisted EIP-1193 methods are relayed over `postMessage`; signatures/txs always pop the user's own wallet UI.

### `pantessa/desk`

- `driveJob(options)` — poll a Pantessa job and sign every leg it offers with your own signer (`tx` / `txChain` incl. re-quotes / `hlAction` / `hlBatch`), completing each one; resolves when the job is `done` / `failed` / `canceled`. `dryRun: true` classifies and stops before the first broadcast.
- `openAndExecute(options)` — `broker_open` → pick an option (default: the first funding route when the wallet is short, else proceed) → consent `personal_sign` → `broker_execute`; returns `{ intentId, jobId, token, steps }`.
- `deskCall(base, tool, args)` — call one desk MCP tool over plain JSON-RPC (the desk is stateless Streamable HTTP: no `initialize`, no session header).
- `legViewOf(step)` / `deskNextOf(job)` — the mirror of the app's `lib/desk-wire.ts`: classify a raw Jobs-API step into a `DeskLegView`, or answer "what should I do right now" for a whole job.
- `HL_DOMAIN_CHAIN_ID`, `HL_NONCE_LIFE_MS`, `LEG_OFFER_TTL_MS`, `BUILD_RETRY_MS`, `SETTLE_RETRY_MS` — the wire's own constants, by name.
- `deskExecuteConsentMessage(intentId, wallet)` — the exact consent bytes the desk recovers.
- `firstFundableOption(options, plan)` — the default option picker.
- `DeskError` / `DEFAULT_RPC`.

### `pantessa/checkout`

- `createCheckout({ apiKey, baseUrl?, fetch? })` — `orders.create(input)` (`amount`, `currency`, `successUrl`, optional `cancelUrl`, `reference`, `metadata`, `description`, `expiresInSeconds`) → `{ id, url, amountUsdc, expiresAt, status, livemode }`; `orders.retrieve(id)`; `orders.list({ status?, since?, limit? })`.
- `checkout.store.retrieve()` → `CheckoutStore`: `{ name, paused, livemode, stocks: { offered, shares } }`. Your store as the server knows it, so a site can label its own button truthfully. Needs a server that has the read; otherwise (a 404, or a web page in place of JSON) it throws `CheckoutError` with code `not_found`. Only a literal `true` from the server reads as true.
- `verifyWebhook(rawBody, signatureHeader, secret, { toleranceSeconds? })` — verifies `X-Pantessa-Signature` against the raw body and returns the event (`CheckoutEvent`); throws `CheckoutError('signature')`. An event type it does not know is returned, not refused. `isPaidEvent(event)` narrows to `checkout.order.paid`.
- `nextWebhookHandler({ secret, onPaid, onEvent? })` / `expressWebhookHandler({ secret, onPaid, onEvent? })` — route handlers that read the raw body and verify. `onPaid` runs for `checkout.order.paid` only, with the narrowed event. `onEvent` is the optional catch-all: with `onPaid` it gets every other verified type; alone it gets every verified type, paid included. One of the two is required. 400 unverified (nothing runs), 500 when a callback throws so the delivery is retried, 200 otherwise.
- `signWebhookPayload(rawBody, secret, timestamp)` — the same signature, for your own tests.
- Reading what arrived. Each takes an order, a verified event or a paid event's `data` (`CheckoutPaidSource`), is pure, and never throws; anything not paid reads as nothing.
  - `paidInShares(x)` → `boolean`: true when the order was paid in shares as they are (`paidWith` is `stock`). No USDC moved.
  - `sharesReceived(x)` → `CheckoutShareReceived[]`: one entry per holding (`symbol`, `token`, `decimals`, `amountAtomic`, `amount`, `chain`, `chainId`, `txHash`, and `priceUsd`, `priceAsOf`, `valueUsd` always present). `[]` unless paid in shares. An entry without a price is dropped.
  - `sharesValueUsd(x)` → `string`: what those shares were worth when the server priced them (`'430.00'`); `'0.00'` when none arrived.
  - `usdcReceived(x)` → `CheckoutUsdcReceived`: `{ amount: '430.00', amountAtomic: '430000000' }`; zeros when no USDC arrived (paid in shares, or not paid). Book this, not `amountUsdc`.
  - `describeReceived(x)` → `string`: `'430.00 USDC'`, `'1.2034 AAPL + 0.5 SPY (worth $430.00)'`, or `'nothing yet'`. For a log line or an email, never for sums.
- `samplePaidEvent(overrides?)` / `sampleSharesPaidEvent(overrides?)` → `CheckoutPaidEvent`: a USDC-paid event and a share-paid one (two holdings), for your own tests of your own code. `overrides` replace fields of `data`. Never a payment: the id starts `co_sample` whatever you pass, and that id is how a handler tells a sample.
- `CheckoutError` (`code`: `network` / `auth` / `invalid` / `not_found` / `rate_limited` / `unavailable` / `server` / `signature`), `CHECKOUT_PAID_EVENT`, `CHECKOUT_DEFAULT_BASE_URL`.

### Helpers

- `usdcAddress(network)` — canonical USDC contract for a supported network.
- `usdToAtomic(amount, decimals?)` — safe USD → atomic-units conversion.
- `encodePayment` / `decodePayment` — base64 JSON codec for headers.

---

## Development

```bash
npm install
npm run build     # bundles ESM + CJS + d.ts via tsup
npm run typecheck
npm test
```

To publish:

```bash
npm run build
npm publish
```

---

## License

MIT © Pantessa
