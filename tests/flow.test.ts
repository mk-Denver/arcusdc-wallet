/**
 * Arc-only invoice, simulate-pay, sweep, watcher, and webhook flow.
 * Requires Postgres at DATABASE_URL (defaults to local arcpay).
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { migrate, sql } from '../server/db'
import { hashToken } from '../server/keys'
import { createInvoice, cancelInvoice, expireDueInvoices, mustGetInvoice } from '../server/invoices'
import { simulatePayment, listPaymentsForInvoice } from '../server/payments'
import { processPendingSweeps } from '../server/dispatcher'
import { tick, readCursor, setCursor } from '../server/watcher'
import { config } from '../server/config'
import { serializeInvoice, serializePayment, clientConfig } from '../server/serialize'
import { emitEvent, createEndpoint, deliverDue } from '../server/webhooks'
import { buildApi } from '../server/api'

const SECRET = 'sk_test_flow_arc_only'

beforeAll(async () => {
  await migrate()
  await sql`
    insert into api_keys (id, kind, key_hash, key_prefix, label)
    values ('key_flow_secret', 'secret', ${hashToken(SECRET)}, ${SECRET.slice(0, 12)}, 'flow test')
    on conflict (key_hash) do nothing
  `
})

describe('simulate invoice flow on Arc', () => {
  test('creates an invoice bound to the active Arc chain list', async () => {
    const { invoice, token, created } = await createInvoice({
      amount: '12.50',
      externalId: `flow-${Date.now()}`,
      description: 'arc only',
    })
    expect(created).toBe(true)
    expect(token.startsWith('cs_')).toBe(true)
    expect(invoice.status).toBe('open')
    expect(invoice.deposit_address.startsWith('0x')).toBe(true)
    const view = serializeInvoice(invoice)
    expect(view.amount).toBe('12.5')
    expect(view.source_chain_id).toBeNull()
  })

  test('simulate pay confirms on the active Arc chain, sweeps, and marks paid', async () => {
    const { invoice } = await createInvoice({ amount: '3.00', description: 'simulate pay' })
    const result = await simulatePayment(invoice.id, config.hub.chainId, 3_000_000n)
    expect(result).not.toBeNull()
    expect(result!.invoice.status).toBe('paid')
    expect(result!.payment.chain_id).toBe(config.hub.chainId)

    const payments = await listPaymentsForInvoice(invoice.id)
    expect(payments).toHaveLength(1)
    expect(serializePayment(payments[0]!).chain_key).toBe('arc')
    expect(serializePayment(payments[0]!).chain_id).toBe(config.hub.chainId)

    await processPendingSweeps()
    const sweeps = await sql`select status, source_chain_id, tx_hashes from sweeps where invoice_id = ${invoice.id}`
    expect(sweeps[0]?.status).toBe('completed')
    expect(Number(sweeps[0]?.source_chain_id)).toBe(config.hub.chainId)

    const paid = await mustGetInvoice(invoice.id)
    expect(paid.source_chain_id).toBe(config.hub.chainId)
    expect(paid.payment_tx_hash).toBeTruthy()
  })

  test('cancel and expiry still work', async () => {
    const { invoice } = await createInvoice({ amount: '1.00' })
    const cancelled = await cancelInvoice(invoice.id)
    expect(cancelled.status).toBe('cancelled')

    const open = await createInvoice({ amount: '1.00', expiresInSeconds: 60 })
    await sql`update invoices set expires_at = now() - interval '1 second' where id = ${open.invoice.id}`
    const expired = await expireDueInvoices()
    expect(expired).toBeGreaterThan(0)
    expect((await mustGetInvoice(open.invoice.id)).status).toBe('expired')
  })
})

describe('watcher and dispatcher in simulate mode', () => {
  test('simulate tick settles pending sweeps without scanning RPC', async () => {
    const { invoice } = await createInvoice({ amount: '2.00' })
    await simulatePayment(invoice.id, config.hub.chainId, 2_000_000n)
    await tick()
    const sweeps = await sql`select status from sweeps where invoice_id = ${invoice.id}`
    expect(sweeps[0]?.status).toBe('completed')
  })

  test('chain cursors persist by chain id', async () => {
    await setCursor(config.hub.chainId, 42n)
    expect(await readCursor(config.hub.chainId)).toBe(42n)
  })
})

describe('client config and HTTP simulate checkout', () => {
  test('client config exposes Arc only, with gas metadata', () => {
    const view = clientConfig()
    expect(view.chains).toHaveLength(1)
    expect(view.chains[0]?.key).toBe('arc')
    expect(view.chains[0]?.chainId).toBe(config.hub.chainId)
    expect(view.chains[0]?.nativeGas.sharedWithPaymentToken).toBe(true)
    expect(view.chains[0]?.nativeGas.minFeePerGasWei).toBe('20000000000')
    expect(view.hub.key).toBe('arc')
  })

  test('HTTP create + checkout session + demo pay', async () => {
    const app = buildApi()
    const created = await app.request('/v1/invoices', {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '4.00', description: 'http flow' }),
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as { invoice: { id: string }; client_secret: string }
    expect(body.invoice.id.startsWith('inv_')).toBe(true)

    const session = await app.request('/v1/sessions/current', {
      headers: { 'x-session-token': body.client_secret },
    })
    expect(session.status).toBe(200)
    const checkout = (await session.json()) as { checkout: { chains: Array<{ key: string; chainId: number }>; simulate: boolean } }
    expect(checkout.checkout.simulate).toBe(true)
    expect(checkout.checkout.chains).toEqual([
      expect.objectContaining({ key: 'arc', chainId: config.hub.chainId }),
    ])

    const pay = await app.request('/v1/dev/pay', {
      method: 'POST',
      headers: { 'x-session-token': body.client_secret, 'content-type': 'application/json' },
      body: JSON.stringify({ chain_key: 'arc' }),
    })
    expect(pay.status).toBe(200)

    const fetched = await app.request(`/v1/invoices/${body.invoice.id}`, {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    const invoice = (await fetched.json()) as { invoice: { status: string; source_chain_id: number } }
    expect(invoice.invoice.status).toBe('paid')
    expect(invoice.invoice.source_chain_id).toBe(config.hub.chainId)
  })
})

describe('webhooks for invoice events', () => {
  test('records invoice.created deliveries', async () => {
    const endpoint = await createEndpoint('https://example.com/arcpay-test-hook')
    const { invoice } = await createInvoice({ amount: '1.25', description: 'webhook' })
    const rows = await sql`
      select event_type, payload from webhook_deliveries
      where endpoint_id = ${endpoint.id}
      order by created_at desc
      limit 5
    `
    const created = rows.find((row: { event_type: string }) => row.event_type === 'invoice.created')
    expect(created).toBeTruthy()
    const payload = typeof created!.payload === 'string' ? JSON.parse(created!.payload) : created!.payload
    expect(payload.data.invoice_id).toBe(invoice.id)
    expect(payload.data.chains[0].key).toBe('arc')
  })

  test('emitEvent + deliverDue attempts delivery', async () => {
    await emitEvent('webhook.test', null, { ping: true })
    const attempted = await deliverDue(10)
    expect(attempted).toBeGreaterThanOrEqual(0)
  })
})
