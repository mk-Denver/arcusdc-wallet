import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { migrate, sql } from '../server/db'
import { hashToken } from '../server/keys'
import { buildApi } from '../server/api'
import { createInvoice } from '../server/invoices'
import { simulatePayment } from '../server/payments'
import { config } from '../server/config'

const SECRET = 'sk_test_developers_view'
const ADMIN = 'developers-admin-pass'
const previousWebhookAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE

function cookieFrom(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? ''
  return raw.split(';')[0] ?? ''
}

beforeAll(async () => {
  process.env.ADMIN_PASSWORD = ADMIN
  process.env.WEBHOOK_ALLOW_PRIVATE = 'true'
  await migrate()
  await sql`
    insert into api_keys (id, kind, key_hash, key_prefix, label)
    values ('key_dev_secret', 'secret', ${hashToken(SECRET)}, ${SECRET.slice(0, 12)}, 'developers test')
    on conflict (key_hash) do nothing
  `
})

describe('developers / integrations endpoints', () => {
  test('serves the wallet home, settings, and developers pages', async () => {
    const app = buildApi()
    const home = await app.request('/')
    const settings = await app.request('/settings')
    const developers = await app.request('/developers')
    expect(home.status).toBe(200)
    expect(settings.status).toBe(200)
    expect(developers.status).toBe(200)
    const walletHtml = await home.text()
    expect(walletHtml).toContain('Receive')
    expect(walletHtml).toContain('Send')
    const html = await developers.text()
    expect(html).toContain('Developers / Integrations')
    expect(html).toContain('/v1/verify')
    expect(html).toContain('x-arcpay-signature')
  })

  test('admin can manage keys, webhooks, and verify a paid invoice', async () => {
    const app = buildApi()
    const login = await app.request('/v1/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN }),
    })
    expect(login.status).toBe(200)
    const cookie = cookieFrom(login)
    expect(cookie.startsWith('arcpay_admin=')).toBe(true)

    const createdKey = await app.request('/v1/admin/keys', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'secret', label: 'shop backend' }),
    })
    expect(createdKey.status).toBe(201)
    const keyBody = (await createdKey.json()) as { key: string; api_key: { id: string } }
    expect(keyBody.key.startsWith('sk_')).toBe(true)

    const listed = await app.request('/v1/admin/keys', { headers: { cookie } })
    expect(listed.status).toBe(200)

    const webhook = await app.request('/v1/admin/webhooks/endpoints', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/arcpay-admin-hook' }),
    })
    expect(webhook.status).toBe(201)
    const hookBody = (await webhook.json()) as { endpoint: { secret: string; url: string } }
    expect(hookBody.endpoint.secret.startsWith('whsec_')).toBe(true)

    const testEvent = await app.request('/v1/admin/webhooks/test', { method: 'POST', headers: { cookie } })
    expect(testEvent.status).toBe(200)

    const { invoice } = await createInvoice({ amount: '6.00', description: 'verify widget' })
    const paid = await simulatePayment(invoice.id, config.hub.chainId, 6_000_000n)
    expect(paid?.payment.tx_hash).toBeTruthy()

    const byInvoice = await app.request(`/v1/admin/verify?invoice_id=${invoice.id}`, { headers: { cookie } })
    expect(byInvoice.status).toBe(200)
    const invoiceResult = (await byInvoice.json()) as { verified: boolean; match: string; invoice: { status: string } }
    expect(invoiceResult.match).toBe('invoice')
    expect(invoiceResult.verified).toBe(true)
    expect(invoiceResult.invoice.status).toBe('paid')

    const byTx = await app.request(`/v1/verify?tx_hash=${encodeURIComponent(paid!.payment.tx_hash ?? '')}`, {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(byTx.status).toBe(200)
    const txResult = (await byTx.json()) as { verified: boolean; match: string; payments: Array<{ chain_key: string }> }
    expect(txResult.match).toBe('tx_hash')
    expect(txResult.verified).toBe(true)
    expect(txResult.payments[0]?.chain_key).toBe('arc')

    const revoked = await app.request(`/v1/admin/keys/${keyBody.api_key.id}/revoke`, {
      method: 'POST',
      headers: { cookie },
    })
    expect(revoked.status).toBe(200)
  })

  test('verify rejects missing auth and unknown ids', async () => {
    const app = buildApi()
    const unauth = await app.request('/v1/verify?invoice_id=inv_missing')
    expect(unauth.status).toBe(401)

    const missing = await app.request('/v1/verify?invoice_id=inv_missing', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(missing.status).toBe(200)
    const body = (await missing.json()) as { verified: boolean; match: string | null }
    expect(body.verified).toBe(false)
    expect(body.match).toBeNull()
  })
})

afterAll(() => {
  if (previousWebhookAllowPrivate === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE
  else process.env.WEBHOOK_ALLOW_PRIVATE = previousWebhookAllowPrivate
})
