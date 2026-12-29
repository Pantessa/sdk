# checkout-stocks: a tiny store that reads what arrived

One file, plain Node `http`, no framework. It:

1. asks Pantessa what its store takes (`checkout.store.retrieve()`), so its
   button says only what is true;
2. makes an order with `PANTESSA_API_KEY` and prints the pay URL;
3. verifies the webhook with `verifyWebhook` (raw body first), handles each
   event id once, acts on a paid order only, and does nothing for a sample
   event (its order id starts `co_sample`);
4. branches on `paidInShares(event)`: it books the shares that arrived
   (`sharesReceived`), or the USDC that arrived (`usdcReceived`), never the
   order's price;
5. prints what arrived in one line with `describeReceived`.

It is an example to read and run, not a package: it is not part of the
`pantessa` npm tarball.

## Run it

It needs `pantessa` 1.4.0 or later and Node 18 or later.

Inside this repository (the example imports the package by its own name, so
build it first):

```bash
npm install
npm run build
PANTESSA_API_KEY=yf_... PANTESSA_WEBHOOK_SECRET=whsec_... node examples/checkout-stocks/server.mjs
```

Anywhere else: copy `server.mjs` into a folder, run `npm install pantessa`,
and start it the same way.

| Variable | What it is |
|---|---|
| `PANTESSA_API_KEY` | Your secret key (`yf_…`), from pantessa.com/dashboard/keys. Required. |
| `PANTESSA_WEBHOOK_SECRET` | Your webhook secret (`whsec_…`), shown once on pantessa.com/dashboard/checkout. Required. |
| `PANTESSA_BASE_URL` | Optional. Another Pantessa server, such as one on your own machine. Default `https://www.pantessa.com`. |
| `PORT` | Optional. Default `4242`. |
| `PUBLIC_URL` | Optional. The address a buyer's browser reaches this example at. Default `http://localhost:<PORT>`. |

Everything comes from the environment. Keep the key and the secret out of any
file you commit.

Two things to know before you point it at pantessa.com:

- An order made with a real key there is a real order. If somebody pays it,
  real USDC or real shares move to your payout address.
- Pantessa sends a buyer back, and sends webhooks, to public `https`
  addresses only. Set `PUBLIC_URL` to one that reaches this example (a tunnel
  works), and set `<PUBLIC_URL>/webhook` as your webhook URL on the dashboard.
  With the default `http://localhost` address, making the order is refused
  and the terminal says why.

## Try the handler without a payment

`send-sample.mjs` signs a sample event with your secret and posts it at the
running example:

```bash
PANTESSA_WEBHOOK_SECRET=whsec_... node examples/checkout-stocks/send-sample.mjs shares
PANTESSA_WEBHOOK_SECRET=whsec_... node examples/checkout-stocks/send-sample.mjs usdc
```

It posts to `http://localhost:4242/webhook`. If you started the store with
another `PORT`, give this script the same `PORT`; or set `WEBHOOK_URL` to the
store's full webhook address.

The script prints the store's answer (`200` and `{"received":true}`; `400` when
the secret is not the store's). The store verifies the sample, reads it, and
does nothing with it. It prints, for the first:

```
SAMPLE co_sample_… (sample-order-1): 1.2034 AAPL + 0.5 SPY (worth $430.00). Not a payment: nothing shipped, nothing booked.
```

A sample tests your code and nothing else. It is not a payment: nothing moved
on any chain, its id starts `co_sample`, and `orders.retrieve` does not know
it. The store tells a sample by that id and skips it before it books or
ships, so a signed sample posted at a deployed store does nothing. For a real
paid order the store prints `PAID …` and a `booked:` line with what it
recorded.

## What to copy into your own store

- Verify before you parse, and fulfil on `checkout.order.paid` only.
- Fulfil only an order your own system made: look its id up in your own
  records before you ship. Skip a sample (`co_sample…`) first. `livemode` is
  not that check: it marks an order made in a test run or on a test server.
- Fulfil the same way however it was paid. Paid is paid.
- `funding: true` on an order is not paid. The buyer is selling holdings for
  USDC in their own wallet; the status stays `open`.
- Record what arrived, not the price. `amountUsdc` is the order's price in
  dollars on every order. When `paidInShares` is true, no USDC moved.
- Do sums on `amountAtomic` with `BigInt`. `describeReceived` is for people to
  read; never parse it.
