// Post a signed SAMPLE paid event at the example's webhook, to see what the handler does with it.
//   node send-sample.mjs shares     an order paid in shares as they are (two holdings)
//   node send-sample.mjs usdc       an order paid in USDC
// A sample is not a payment: nothing moved, its id starts co_sample and its livemode is false.
import { samplePaidEvent, sampleSharesPaidEvent, signWebhookPayload } from 'pantessa/checkout'

const secret = process.env.PANTESSA_WEBHOOK_SECRET
if (!secret) {
  console.error('Set PANTESSA_WEBHOOK_SECRET to the same value the example store runs with.')
  process.exit(1)
}
const target = process.env.WEBHOOK_URL || `http://localhost:${Number(process.env.PORT) || 4242}/webhook`
const make = process.argv[2] === 'usdc' ? samplePaidEvent : sampleSharesPaidEvent
// A new id each run, so the store's "handle each event once" does not skip it.
const event = make({ id: `co_sample_${Date.now()}`, reference: 'sample-order-1' })
const body = JSON.stringify(event)
const signature = await signWebhookPayload(body, secret, Math.floor(Date.now() / 1000))
const res = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pantessa-signature': signature }, body }).catch(() => null)
if (!res) {
  console.error(`Nothing answered at ${target}. Start the example store first. If it runs on another port, give this script the same PORT, or set WEBHOOK_URL to its webhook address.`)
  process.exit(1)
}
console.log(`${target} answered ${res.status}: ${await res.text()}`)
