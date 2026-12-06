/**
 * End-to-end webhook check: start a receiver that verifies the SDK signature,
 * run the gateway in-process, enqueue an event, deliver it, and assert.
 *
 *   bun run scripts/webhook-e2e.ts
 */

process.env.DATABASE_URL ??= 'postgres://arcpay:arcpay@localhost:5432/arcpay'
process.env.PAYMENTS_MODE = 'simulate'
process.env.PAYMENTS_NETWORK = 'testnet'
process.env.SECRET_KEY = 'sk_test_webhook_e2e'
process.env.PUBLISHABLE_KEY = 'pk_test_webhook_e2e'
process.env.WEBHOOK_ALLOW_PRIVATE = 'true'

const { verifyWebhookSignature } = await import('../sdk/arcpay.js')
const { migrate, closeDb } = await import('../server/db')
const { buildApi } = await import('../server/api')
const { ensureBootstrapKeys } = await import('../server/keys')
const { deliverDue } = await import('../server/webhooks')

const received: Array<{ verified: boolean; event: any }> = []
let secret = ''

const receiver = Bun.serve({
  port: 3999,
  async fetch(req) {
    const body = await req.text()
    const header = req.headers.get('x-arcpay-signature') ?? ''
    const verified = await verifyWebhookSignature({ rawBody: body, header, secret })
    received.push({ verified, event: body ? JSON.parse(body) : null })
    return new Response('ok')
  },
})

await migrate()
await ensureBootstrapKeys()
const app = buildApi()
const gateway = Bun.serve({ port: 8788, fetch: app.fetch })

const auth = { authorization: 'Bearer sk_test_webhook_e2e' }
const endpointRes = await fetch('http://localhost:8788/v1/webhooks/endpoints', {
  method: 'POST',
  headers: { ...auth, 'content-type': 'application/json' },
  body: JSON.stringify({ url: 'http://localhost:3999/hook', secret: 'whsec_e2e' }),
})
secret = (await endpointRes.json()).endpoint.secret

await fetch('http://localhost:8788/v1/webhooks/test', { method: 'POST', headers: auth })

let result = { delivered: 0, verified: false, eventType: null as string | null }
for (let i = 0; i < 10; i += 1) {
  result.delivered = await deliverDue(50)
  const match = received.find((item) => item.event?.type === 'webhook.test')
  if (match) {
    result.verified = match.verified
    result.eventType = match.event.type
    break
  }
  await Bun.sleep(200)
}

console.log(JSON.stringify(result, null, 2))

receiver.stop()
gateway.stop()
await closeDb()
process.exit(result.verified && result.eventType === 'webhook.test' ? 0 : 1)
