// A tiny store that takes a payment with Pantessa Checkout and reads what arrived: USDC, or shares as they are.
// Plain Node, no framework. Run it with:  node server.mjs   (see README.md for the environment it needs)
import http from 'node:http'
import { CheckoutError, createCheckout, describeReceived, isPaidEvent, paidInShares, sharesReceived, usdcReceived, verifyWebhook } from 'pantessa/checkout'

const { PANTESSA_API_KEY, PANTESSA_WEBHOOK_SECRET, PANTESSA_BASE_URL } = process.env
const PORT = Number(process.env.PORT) || 4242
// Where a buyer's browser can reach this example. Pantessa's own site only sends a buyer back to a public https address.
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '')

if (!PANTESSA_API_KEY || !PANTESSA_WEBHOOK_SECRET) {
  console.error('Set PANTESSA_API_KEY (yf_…) and PANTESSA_WEBHOOK_SECRET (whsec_…) in the environment. See README.md.')
  process.exit(1)
}

const checkout = createCheckout({ apiKey: PANTESSA_API_KEY, baseUrl: PANTESSA_BASE_URL })
const handled = new Set() // event ids already handled: a delivery is retried with the same id
const books = [] // this example's whole ledger: one line per thing that arrived

/** Ask the store what it takes, so the button says only what is true. An older server cannot say: then say nothing about stocks. */
async function buttonLabel() {
  try {
    const store = await checkout.store.retrieve()
    if (store.paused) return `${store.name} is not taking payments just now`
    if (store.stocks.shares) return 'Pay with USDC or tokenized stocks (we receive the shares as they are)'
    if (store.stocks.offered) return 'Pay with USDC or tokenized stocks (sold for USDC in your own wallet)'
    return 'Pay with USDC'
  } catch (err) {
    if (err instanceof CheckoutError && err.code === 'not_found') return 'Pay with USDC'
    throw err
  }
}

async function makeOrder() {
  const order = await checkout.orders.create({
    amount: '5.00',
    currency: 'USD',
    reference: `example-${Date.now()}`,
    description: 'One example thing',
    successUrl: `${PUBLIC_URL}/thanks`,
    cancelUrl: `${PUBLIC_URL}/`,
  })
  console.log(`Order ${order.id} for ${order.amountUsdc} USDC${order.livemode ? '' : ' (test order)'}. Pay it here:\n  ${order.url}`)
  return order
}

/** The webhook: verify the RAW body first, then act on a paid order only, once. */
async function webhook(rawBody, signature) {
  const event = await verifyWebhook(rawBody, signature, PANTESSA_WEBHOOK_SECRET) // throws CheckoutError('signature')
  if (!isPaidEvent(event)) return // a test event, or a type added later: verified, and not a payment
  const order = event.data
  // A sample event is not a payment: its order id starts co_sample. Answer 200; ship nothing, record nothing.
  if (order.id.startsWith('co_sample')) return void console.log(`SAMPLE ${order.id} (${order.reference}): ${describeReceived(event)}. Not a payment: nothing shipped, nothing booked.`)
  if (handled.has(event.id)) return
  handled.add(event.id)

  if (paidInShares(event)) {
    // Shares arrived at the payout address on Robinhood Chain. No USDC moved: order.amountUsdc is only the price.
    for (const share of sharesReceived(event)) {
      books.push({ order: order.id, kind: 'shares', symbol: share.symbol, token: share.token, amountAtomic: share.amountAtomic, decimals: share.decimals, priceUsd: share.priceUsd, priceAsOf: share.priceAsOf, valueUsd: share.valueUsd, txHash: share.txHash })
    }
  } else {
    books.push({ order: order.id, kind: 'usdc', amountAtomic: usdcReceived(event).amountAtomic, txHash: order.txHash })
  }
  // Fulfilling is the same either way: paid is paid.
  console.log(`PAID ${order.id} (${order.reference}): ${describeReceived(event)}${order.livemode ? '' : ' [test order]'}`)
  console.log(`  booked: ${JSON.stringify(books.filter((b) => b.order === order.id))}`)
}

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))).on('error', reject)
})
const send = (res, status, type, body) => res.writeHead(status, { 'content-type': type }).end(body)
const page = (body) => `<!doctype html><meta charset="utf-8"><title>Example store</title><body style="font-family:sans-serif;margin:3rem">${body}`
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', PUBLIC_URL)
  try {
    if (req.method === 'POST' && url.pathname === '/webhook') {
      try {
        await webhook(await readBody(req), req.headers['x-pantessa-signature'])
      } catch (err) {
        if (err instanceof CheckoutError && err.code === 'signature') return send(res, 400, 'application/json', JSON.stringify({ error: err.message }))
        throw err // a 500 below: Pantessa delivers the same event again
      }
      return send(res, 200, 'application/json', '{"received":true}')
    }
    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, 'text/html', page(`<h1>One example thing, $5.00</h1><form method="post" action="/buy"><button>${escapeHtml(await buttonLabel())}</button></form>`))
    }
    if (req.method === 'POST' && url.pathname === '/buy') {
      const order = await makeOrder()
      return res.writeHead(303, { location: order.url }).end()
    }
    if (req.method === 'GET' && url.pathname === '/thanks') {
      // The redirect alone proves nothing: read the order.
      const order = await checkout.orders.retrieve(url.searchParams.get('order') ?? '')
      const words = order.status === 'paid' ? `Paid. We received ${describeReceived(order)}.` : `Not paid yet (the order is ${order.status}${order.funding ? ', and the buyer is selling holdings for USDC' : ''}).`
      return send(res, 200, 'text/html', page(`<h1>${escapeHtml(words)}</h1><a href="/">Back</a>`))
    }
    send(res, 404, 'text/plain', 'Not found')
  } catch (err) {
    console.error(err instanceof CheckoutError ? `Checkout error (${err.code}): ${err.message}` : err)
    send(res, 500, 'text/plain', 'Something went wrong. See the terminal.')
  }
})

server.listen(PORT, async () => {
  console.log(`Example store on ${PUBLIC_URL} (webhook: POST ${PUBLIC_URL}/webhook)`)
  try {
    console.log(`The button will say: "${await buttonLabel()}"`)
    await makeOrder()
  } catch (err) {
    console.error(err instanceof CheckoutError ? `Checkout error (${err.code}): ${err.message}` : err)
  }
})
