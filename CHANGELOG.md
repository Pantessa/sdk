# Changelog

## 1.4.0

- **`pantessa/checkout`: an order paid in tokenized stocks is as easy to
  handle correctly as one paid in USDC.** A buyer who holds tokenized stocks
  on Robinhood Chain pays in one of two ways: sold for USDC in the buyer's own
  wallet (you receive USDC, `paidWith` is `usdc`), or, for a store that opted
  in, shares as they are (`paidWith` is `stock`, no USDC moved, `received`
  lists the shares). Fulfilling is the same. Recording is not, and the
  classic mistake is booking `amountUsdc`, which is the order's price, as USDC
  received. New, all additive:
  - `checkout.store.retrieve()` returns `CheckoutStore`: `{ name, paused,
    livemode, stocks: { offered, shares } }`, so a site can label its own
    button truthfully. It needs a server that has the read: one that does not
    answers 404 and the call throws `CheckoutError` with code `not_found`.
    A host that serves its "not found" page with status 200 reads the same
    way: a 2xx answer that is not JSON is `not_found` for this read, never a
    store and never `invalid`.
    Only a literal `true` from the server reads as true.
  - `paidInShares(x)`, `sharesReceived(x)`, `sharesValueUsd(x)`,
    `usdcReceived(x)` and `describeReceived(x)` read what arrived from an
    order, a verified event or a paid event's `data`. They are pure and never
    throw (a handler that throws is delivered again, which would hold up a
    paid order). Anything not paid, `funding: true` included, reads as
    nothing.
  - Those helpers read a payment only from a paid order, a paid event, or a
    paid event's `data`, which carries the order's `id` and a `paidAt`. An
    object with an `id` and no `status` that does not say when it was paid (a
    store's own row, a pay link) reads as nothing, never as money.
  - `sharesReceived` returns `CheckoutShareReceived` entries: `priceUsd`,
    `priceAsOf` (an ISO time) and `valueUsd` are required, not optional. An
    entry without them is dropped, not returned half-read.
  - `usdcReceived` returns `{ amount, amountAtomic }` as strings, zeros for an
    order paid in shares. A paid order from a server too old to send
    `received` reads its price, because such a server is only ever paid in
    USDC.
  - `describeReceived` gives one line for a log or an email (`'430.00 USDC'`,
    `'1.2034 AAPL + 0.5 SPY (worth $430.00)'`). Never for sums.
  - `samplePaidEvent(overrides?)` and `sampleSharesPaidEvent(overrides?)`
    return a `checkout.order.paid` event with the keys a real one has, for
    your own tests of your own handler with `signWebhookPayload`. They are
    never a payment: the id starts `co_sample`, `livemode` is always false and
    the transaction hash is zeros that end `fa4e`.
- **Types:** `CheckoutStore`, `CheckoutShareReceived`, `CheckoutUsdcReceived`,
  `CheckoutPaidSource`. The `Checkout` interface gains `store`; a hand-written
  mock typed as `Checkout` needs that member added. Nothing else changes for
  existing code.
- **README:** a section, "Paid in tokenized stocks". A runnable example store
  is in `examples/checkout-stocks` in the repository (not in the npm
  package). The quickstart's webhook handler skips a sample by its id, like
  every other handler printed there.
- **Doc comments:** the three handler examples in the comments of
  `pantessa/checkout` (what an editor shows on hover) skip a sample by its id
  too. Comments only: no code changed.

## 1.3.0

- **BEHAVIOUR CHANGE in `verifyWebhook`: verified no longer means paid.** An
  event of a type this version does not know is returned, not refused: check
  `event.type` or use `isPaidEvent(event)` before you fulfil. (1.2.0 refused a
  body without `data.id`, which new event types, such as a test event, may
  not carry.) The return type is `CheckoutEvent = CheckoutPaidEvent |
  CheckoutOtherEvent` (its `data` is `{}` when the event carries none). Code
  that narrows with `event.type === 'checkout.order.paid'` keeps compiling. A
  body that is not a string is refused with a clear message.
- **`pantessa/checkout`: route handlers that read the raw body, verify, and
  fulfil only on a paid order.** The classic webhook mistakes are parsing the
  body before checking its signature, and fulfilling on any event. Two helpers
  remove both:
  - `nextWebhookHandler({ secret, onPaid, onEvent? })` returns a
    `(Request) => Response` handler for a Next.js App Router route (and any
    Fetch-API runtime).
  - `expressWebhookHandler({ secret, onPaid, onEvent? })` for Express. Works
    behind `express.raw({ type: 'application/json' })` or reads the stream
    itself; a body `express.json()` already parsed is refused with a 500 that
    says how to mount the route. No dependency on Express.
  - `onPaid(event)` runs for `checkout.order.paid` ONLY, with the narrowed
    event. Every other verified type is answered 200 and never reaches it.
    `onEvent` is the optional catch-all: with `onPaid` it receives every other
    type (never the paid one); alone it receives every verified event, paid
    included. Giving neither is a type error and throws when the handler is
    made.
  - 400 when the delivery is not verified (no callback runs), 500 when the
    secret is unset or a callback throws (Pantessa delivers again), else 200.
- **Optional `description` on an order:** one plain line (at most 160
  characters, plain text) the buyer reads on the pay page, and read back on the
  created order and the order. Sent only when given; a server that does not
  take it yet ignores it.
- **Types follow what the server returns today:** `paidWith` (`usdc` or
  `stock`) and `received` (what arrived, including shares on Robinhood Chain for
  a store that takes them) on a paid order and on the paid event; `funding`,
  `fundingStartedAt` and `payLink` on an order. All optional, so nothing breaks.

## 1.2.0

- **New entry point `pantessa/checkout` — take a USDC payment on your own site,
  paid straight to you.** Pantessa Checkout has the shape of a hosted card
  checkout: your server makes an order with its secret key, the buyer pays on
  the hosted pay page (one USDC signature on Base, to your payout address),
  and a signed webhook tells you it was paid.
  - `createCheckout({ apiKey })` with `orders.create`, `orders.retrieve` and
    `orders.list`. `USD` or `EUR` amounts; a euro order is converted at the ECB
    daily reference rate when it is made and held until it expires.
  - `verifyWebhook(rawBody, signatureHeader, secret)` checks
    `X-Pantessa-Signature: t=<seconds>,v1=<hmac>` (HMAC-SHA256 over
    `"<t>.<body>"`, five-minute tolerance) and returns the typed
    `checkout.order.paid` event.
  - There is no field for a receiving address: an order is always paid to the
    payout address set while signed in on the dashboard, so a leaked API key
    cannot redirect a payment.
  - No dependencies and no facilitator: plain `fetch` and Web Crypto, so it
    runs on Node 18+, edge runtimes and workers. Typed `CheckoutError`s
    throughout.

## 1.1.0

- **New entry point `pantessa/desk` — hand it a signer and it gets done.**
  Pantessa's agent desk already compiled an agent's sequenced ask into a
  guarded multi-leg job the agent's own wallet drives off the Jobs API; until
  now every caller had to reimplement four artifact shapes, a server-side
  re-quote recipe, the Hyperliquid relay and a settlement poll by hand. The
  loop is one call now:
  - `driveJob({ base, jobId, token, signer, … })` — polls the job and signs
    whatever the runner offers: a single transaction, a transaction chain
    (re-quoting any step carrying a `refresh` recipe right before it is
    signed), a Hyperliquid L1 action (with its one-time builder-fee cap and
    leverage pre-step), or a batch of them in order. Waits for a **successful**
    receipt before completing, and never posts a completion for a reverted
    transaction. Stops at `done` / `failed` / `canceled`.
  - `openAndExecute({ base, ask, signer, agentKey, … })` — `broker_open` →
    option → consent `personal_sign` → `broker_execute`, returning the
    `{ jobId, token }` that go straight into `driveJob`.
  - `dryRun: true` classifies every leg and returns before the first
    broadcast; a leg the guard withheld comes back with its own sentence.
  - Typed `DeskError`s throughout — a raw `fetch` error never escapes — and a
    leg shape the SDK will not guess at fails closed rather than signing. A
    non-Hyperliquid order (CoW, Seaport) is refused by name.
  - `DeskLegKind`, `DeskLegView`, `DeskLegResult`, `DeskNext`, `legViewOf` and
    `deskNextOf` mirror the app's `lib/desk-wire.ts` line for line, constants
    included (`HL_NONCE_LIFE_MS`, `LEG_OFFER_TTL_MS`, `BUILD_RETRY_MS`,
    `SETTLE_RETRY_MS`); the app's harness pins the two in sync.
  - A Hyperliquid batch is read from `orderRequest.batch`, signed in ONE pass
    and submitted member by member in order; a failure stops the batch and its
    partial result is still posted, so the runner re-offers from exactly there.
    A leg whose nonce window has lapsed is rebuilt (`POST /api/jobs/{id}/retry`),
    never re-signed.
  - The execute consent is **byte-exact** with the desk's own five-line text,
    carrying an `Issued at:` line checked both ways inside ten minutes, and
    `broker_execute` takes `issued_at` + the required `agent_key`. No fallback
    spelling: the desk rebuilds the text from the caller's own string, so drift
    must fail loudly rather than cost a silent second signature.
  - Completions carry only the keys the runner names (`DESK_LEG_RESULT_KEYS` —
    the same nine, in the same order, as the desk's own list), with a lowercase
    64-hex hash; an oversized venue response is dropped rather than breaching
    the 8 KiB cap. A Hyperliquid leg reports the venue's `status` and `fill`
    under their own keys; a `txChain` leg reports every hash with the runner's
    own per-transaction label (`txs[].title`).
  - `headers` are stamped on every call the loop makes, and `pollMs` overrides
    a cadence that otherwise follows the wire's own `BUILD_RETRY_MS` /
    `SETTLE_RETRY_MS`.
  - `DEFAULT_RPC` holds each chain's own public endpoint and deliberately never
    publicnode (whose free tier refuses `eth_getTransactionReceipt`); pass
    `rpc` to use your own provider.

  Additive: nothing existing changed, and the desk MCP surface is untouched.

## 1.0.2

- **The microphone is delegated into the frame** (`allow="… microphone"`).
  The hosted chat's composer now carries a voice button (speak "show me the
  ETH chart" or "buy ten dollars of ETH" and it runs as a typed ask would —
  the wallet signature is still the only gate). A cross-origin iframe
  without the delegation gets a silent permission refusal, so installs on
  1.0.1 and earlier show the mic as blocked; upgrade to enable it.

## 1.0.1

Two embed fixes found by building a complete host app against 1.0.0
([agent-examples/agents/robinhood-desk](https://github.com/Pantessa/agent-examples/tree/main/agents/robinhood-desk)):

- **Inline embeds no longer get pinned to a px height.** The hosted chat fills
  its viewport, so the `resize` it reports normally equals the iframe's
  current height; `mountPantessaChat` wrote that back as an inline
  `height: NNNpx` on every host whose container was sized by a stylesheet
  (no inline style), turning the `100%` iframe into a fixed one that stopped
  following the container on resize. Resize now applies only when the chat
  asks for a genuinely different height.
- **Fullscreen is delegated into the frame** (`allow="… fullscreen"` +
  `allowfullscreen`), so the chat's own fullscreen button works from a
  cross-origin host instead of failing silently.
- `repository.url` points at the `Pantessa` GitHub org (the `Yeetful` org was
  renamed).
- README: the `onEvent` stream (`turn` / `order-signed`) is documented, and
  the recommended pattern for hosts whose users pick a wallet after mount.

## 1.0.0 — renamed to `pantessa`

**BREAKING (package name only).** Yeetful is now Pantessa, and the package
follows: install `pantessa`, import from `pantessa/*`. The pre-rebrand
`yeetful` package continues at `0.11.0` as a thin re-export of this one, marked
deprecated on npm. Every renamed export keeps its old name as a deprecated
alias, so a migration is a package swap plus an import-specifier change — no
call-site changes required.

- `yeetful()` → `pantessa()` (alias: `yeetful`)
- `mountYeetfulChat()` → `mountPantessaChat()` (alias: `mountYeetfulChat`)
- `YeetfulChatOptions` / `YeetfulChatHandle` → `PantessaChatOptions` /
  `PantessaChatHandle` (aliases kept)

**Hosted defaults moved to the current domain.** `www.yeetful.com` now 307s to
`www.pantessa.com`, and a redirect is not a transparent no-op for either of the
places this SDK talks to the hosted app:

- `AgentOptions.ledgerUrl` now defaults to the new `DEFAULT_LEDGER_URL`
  (`https://www.pantessa.com`). The old default was the **apex**
  `https://yeetful.com`, which redirected even before the rename — and `fetch`
  drops the `Authorization` header across a cross-origin redirect, so hosted
  ledger sync and remote budget enforcement failed silently rather than
  erroring. Anyone relying on the default was already unprotected.
- `DEFAULT_RECEIPTS_URL` (earn-side `reportUsage`) moves to the new origin for
  the same reason.

**The embed origin check now survives a redirect.** An iframe pointed at
`https://www.yeetful.com/embed` lands on `https://www.pantessa.com` — so a
parent comparing `event.origin` against one pinned constant dropped *every*
child message: no `ready`, no `resize`, and no host-wallet relay, with nothing
in the console to explain it. `mountPantessaChat` now validates against a
closed first-party allowlist (`FIRST_PARTY_EMBED_ORIGINS`) and pins replies to
whichever accepted origin actually answers. Passing a first-party `origin`
(including the pre-rebrand one) opts into the set; passing a self-hosted origin
still accepts that origin and nothing else.

**Deliberately unchanged.** The `yeetful-embed` postMessage `source`, the `yf_`
/ `yfe_` key prefixes, the embed query-param names, and the `*.yeetful.com` MCP
and facilitator hosts are wire and infrastructure identifiers, not brand
strings. Renaming them would break every install and every stored allowlist
that hasn't upgraded, so the rebrand leaves them alone.

## 0.10.1

- **Fix: 402 bodies of `{}` no longer kill the payment flow.** Some x402 v2
  servers (including @x402/next-based paid doors) put the full discovery
  document base64-encoded in the `payment-required` response header and ship
  a body of `{}`. `createPaymentClient` parsed the empty body as a valid
  challenge, found zero `accepts`, and refused with "No acceptable payment
  requirement matched client constraints". The client now falls back to the
  header challenge whenever the body lacks a usable non-empty `accepts`
  array — regardless of whether the body was valid JSON.

## 0.10.0

- **Embed: publishable embed keys.** `mountYeetfulChat({ key: 'yfe_…' })` —
  the host pays visitors' house-inference credits; plus page-URL reporting
  (`page=`) for per-site embed analytics.

## 0.9.0

- **Embed: host-wallet bridge.** `wallet: 'auto'` relays the host page's
  EIP-1193 provider into the iframe over postMessage — visitors sign with
  the wallet already connected to the host site.

## 0.8.0

- **New entry point: `yeetful/embed`.** `mountYeetfulChat()` drops the
  Yeetful chat iframe into any page in five lines; `sendPrompt(text)` lets
  the host inject prompts (contract `prompt` message).

## 0.7.0

- Export `USDC_DECIMALS`; fix the DTS/express build; richer JSDoc on utils.
- Adopted the versioning rule: every shipped-code PR bumps `version`.

## 0.6.0

- **New: `reportUsage()`** (server) — earn-side receipt reporting so MCP
  services can feed the two-sided dashboard.

## 0.5.0

- **New: org budgets — the two-level cap.** When the API key belongs to an
  organization on yeetful.com, `yeetful()` now reads the org's daily USD cap
  from the policy (`org` block) — summed across all the org's agents, *above*
  each key's own budget — and **refuses to pay** with
  `GrantError('OVER_ORG_BUDGET')` when the org is over its cap or a call's 402
  price would breach it. Over **either** level (per-key or org) stops the
  payment.
- **New: remote kill switch.** The policy + every receipt-sync echo now carry
  a `halted` / `haltReason` flag. When an admin pauses a single agent
  (`AGENT_PAUSED`) or freezes the whole expense account (`ACCOUNT_FROZEN`) on
  the dashboard, the SDK halts **all** payments — a hard stop before any
  budget arithmetic or network call — and resumes on the next policy refresh
  once unfrozen.
- Both ride the same `apiKey` flow as per-key budgets: loaded at startup,
  refreshed from the sync echo and `pay.flushLedger()`, with settled-but-
  unsynced org spend counted locally between syncs. Advisory at the rails for
  SDK agents (this local refusal is the enforcement); the chats Yeetful itself
  executes are hard-stopped server-side. A failed policy fetch degrades open.
- **New: `pay.orgBudget()`** (last-known `OrgBudget` | null) and
  **`pay.status()`** (`{ halted, haltReason }`).
- New `GrantViolation` codes: `OVER_ORG_BUDGET`, `AGENT_PAUSED`,
  `ACCOUNT_FROZEN`. New exported types `OrgBudget`, `HaltStatus`, `HaltReason`.

## 0.4.0

- **New: per-key agent budgets are enforced by the SDK.** On yeetful.com an
  agent IS an API key, and each key can carry a per-day USD budget (dashboard
  → Agents tab). With `apiKey` set, `yeetful()` now loads the key's policy
  from `GET {ledgerUrl}/api/agent/policy` (Bearer auth) before the first
  payment and **refuses to pay** — throwing `GrantError('OVER_AGENT_BUDGET')`
  and emitting/syncing a denial receipt — when the key is over budget or a
  call's 402 price would exceed `remainingTodayUsd`. Budgets are advisory at
  the rails (the agent pays from its own wallet), so this local refusal is
  the enforcement model; hard on-chain enforcement arrives with Coinbase
  Spend Permissions. (This replaces the parked "per-host caps" design
  question from 0.3: budgets are per key, not per host.)
- The budget stays fresh opportunistically: receipt-sync responses echo the
  updated `{ agent }` snapshot, `pay.flushLedger()` re-fetches the policy
  (picking up dashboard edits mid-run), and settled-but-unsynced local spend
  is counted against the budget in the meantime.
- **New: `pay.agentBudget()`** — the last-known `AgentBudget`
  (`keyId` / `label` / `perDayUsd` / `spentTodayUsd` / `remainingTodayUsd` /
  `overBudget`), and the `AgentBudget` type is exported.
- A failed policy fetch is logged via `onEvent` and never blocks payments
  (the grant alone still gates them); the policy GET gets the same
  cross-origin-redirect diagnosis as ledger sync — keep `ledgerUrl` on the
  canonical origin (currently `https://www.yeetful.com`).

## 0.3.2

- Ledger sync: when a receipt POST fails after a cross-origin redirect (e.g.
  apex → www, which silently strips the `Authorization` header), the
  `onEvent` log now names the redirect origin and tells you to point
  `ledgerUrl` at it.

## 0.3.1

- **Fix: x402 v2 challenges crashed the client** (`TypeError: Cannot convert
  undefined to a BigInt`). Gateways that moved to protocol v2 — e.g.
  TripAdvisor's paysponge gateway — price in `amount` (not v1's
  `maxAmountRequired`), use CAIP-2 network ids (`eip155:8453`, not `base`),
  and expect the payment back in a `PAYMENT-SIGNATURE` envelope (not
  `X-PAYMENT`). The client now reads both protocol versions and replies in
  the version the challenge declared; v1 behavior is unchanged.
- Requirement selection skips entries this client can't sign (non-EVM
  networks such as `solana:…`, entries with no parseable amount) instead of
  crashing; an unpayable challenge raises a clean `PaymentError` and the
  agent receipts it as `payment-failed`.
- Settlement tx hashes are read from v2's `payment-response` header as well
  as v1's `x-payment-response`; v2 discovery docs are also parsed from the
  `payment-required` response header when the body isn't JSON.
- New exports: `requirementAtomicAmount()` (version-agnostic price reader),
  `signExactAuthorization()` (bare EIP-3009 payload), and the
  `PaymentEnvelopeV2` type.

## 0.3.0

- **New: hosted-ledger sync.** `yeetful({ wallet, grant, apiKey, ledgerUrl? })` —
  with a yeetful.com API key (`yf_…`, minted on the dashboard) and the hosted
  grant's `id`, every receipt (settlements **and** denials) POSTs to
  `{ledgerUrl}/api/grants/{grant.id}/ledger` with Bearer auth, so dashboard
  budgets and the audit feed include headless agents. Sync is an ordered,
  best-effort chain that never blocks or fails a payment.
- **New: `pay.flushLedger()`** — await before a short-lived script exits so the
  last receipts aren't dropped with the process.
- `apiKey` without `grant.id` warns once via `onEvent` and disables sync.

## 0.2.0

- **New: `yeetful/agent` — the agent expense account.** `yeetful({ wallet, grant })`
  returns a grant-aware paid `fetch` that enforces an allowlist + per-call/per-day/
  lifetime USD caps + expiry **before** signing any x402 payment, pays via the
  existing client, and emits a `Receipt` per call. Throws a typed `GrantError`
  (`NOT_ALLOWED` / `OVER_PER_CALL` / `BUDGET_EXCEEDED` / `EXPIRED` / `REVOKED`) and
  exposes `spentTodayUsd()` / `remainingTodayUsd()` / `spentTotalUsd()`.
- Repositioned the package around spend-controlled x402 for AI agents; the
  existing `client` / `server` / `next` / `express` entries are unchanged.

## 0.1.0

- Initial release: drop-in x402 client + server (`gate`/`withPayment`/
  `paymentRequired`) + facilitator helpers.
