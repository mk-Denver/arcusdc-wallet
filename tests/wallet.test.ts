import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { migrate, sql } from '../server/db'
import { buildApi } from '../server/api'
import { createInvoice } from '../server/invoices'
import { simulatePayment } from '../server/payments'
import { processPendingSweeps } from '../server/dispatcher'
import { config } from '../server/config'
import { ensureWalletAccount, walletBalanceMicro } from '../server/wallet'

const ADMIN = 'wallet-admin-pass'

function cookieFrom(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? ''
  return raw.split(';')[0] ?? ''
}

async function login(app: ReturnType<typeof buildApi>): Promise<string> {
  const loginRes = await app.request('/v1/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN }),
  })
  expect(loginRes.status).toBe(200)
  return cookieFrom(loginRes)
}

beforeAll(async () => {
  process.env.ADMIN_PASSWORD = ADMIN
  await migrate()
})

describe('self-hosted wallet UI and API', () => {
  test('serves the wallet home with balance, receive, and send', async () => {
    const app = buildApi()
    const home = await app.request('/')
    expect(home.status).toBe(200)
    const html = await home.text()
    expect(html).toContain('Receive')
    expect(html).toContain('Send')
    expect(html).toContain('/v1/admin/wallet')
    const wallet = await app.request('/wallet')
    expect(wallet.status).toBe(200)
  })

  test('wallet overview requires admin login', async () => {
    const app = buildApi()
    const denied = await app.request('/v1/admin/wallet')
    expect(denied.status).toBe(401)
  })

  test('overview shows a receive address and simulated balance', async () => {
    const app = buildApi()
    const cookie = await login(app)
    const res = await app.request('/v1/admin/wallet', { headers: { cookie } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      address: string
      balance: string
      qr_png_data_url: string
      can_send: boolean
      chain_id: number
    }
    expect(body.address.startsWith('0x')).toBe(true)
    expect(body.qr_png_data_url.startsWith('data:image/png')).toBe(true)
    expect(body.can_send).toBe(true)
    expect(body.chain_id).toBe(config.hub.chainId)
    expect(body.balance).toBeTruthy()
  })

  test('simulate receive credits the wallet and send debits it', async () => {
    const app = buildApi()
    const cookie = await login(app)
    await ensureWalletAccount()
    const before = await walletBalanceMicro()

    const credited = await app.request('/v1/admin/wallet/simulate-receive', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '8.50', memo: 'test receive' }),
    })
    expect(credited.status).toBe(201)
    expect(await walletBalanceMicro()).toBe(before + 8_500_000n)

    const sent = await app.request('/v1/admin/wallet/send', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        to: '0x00000000000000000000000000000000000000aa',
        amount: '1.25',
        memo: 'test send',
      }),
    })
    expect(sent.status).toBe(201)
    const sendBody = (await sent.json()) as { transfer: { direction: string; amount: string; status: string } }
    expect(sendBody.transfer.direction).toBe('out')
    expect(sendBody.transfer.amount).toBe('1.25')
    expect(sendBody.transfer.status).toBe('confirmed')
    expect(await walletBalanceMicro()).toBe(before + 7_250_000n)
  })

  test('rejects an invalid send address and insufficient funds', async () => {
    const app = buildApi()
    const cookie = await login(app)
    const bad = await app.request('/v1/admin/wallet/send', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'not-an-address', amount: '1.00' }),
    })
    expect(bad.status).toBe(400)

    const tooMuch = await app.request('/v1/admin/wallet/send', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        to: '0x00000000000000000000000000000000000000bb',
        amount: '999999.00',
      }),
    })
    expect(tooMuch.status).toBe(400)
    const err = (await tooMuch.json()) as { error: { code: string } }
    expect(err.error.code).toBe('INSUFFICIENT_FUNDS')
  })

  test('invoice settlement credits the wallet after sweep', async () => {
    await ensureWalletAccount()
    const before = await walletBalanceMicro()
    const { invoice } = await createInvoice({ amount: '3.00', description: 'wallet credit' })
    await simulatePayment(invoice.id, config.hub.chainId, 3_000_000n)
    await processPendingSweeps()
    expect(await walletBalanceMicro()).toBe(before + 3_000_000n)
    const rows = await sql`
      select kind, amount_micro, invoice_id from wallet_transfers
      where invoice_id = ${invoice.id} and kind = 'invoice'
    `
    expect(rows).toHaveLength(1)
  })

  test('admin can create and list payment requests', async () => {
    const app = buildApi()
    const cookie = await login(app)
    const created = await app.request('/v1/admin/invoices', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '9.00', description: 'shop order' }),
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as { invoice: { id: string; status: string }; checkout_url: string }
    expect(body.invoice.status).toBe('open')
    expect(body.checkout_url).toContain('/checkout#token=')

    const listed = await app.request('/v1/admin/invoices', { headers: { cookie } })
    expect(listed.status).toBe(200)
    const listBody = (await listed.json()) as { data: Array<{ id: string }> }
    expect(listBody.data.some((row) => row.id === body.invoice.id)).toBe(true)

    const detail = await app.request(`/v1/admin/invoices/${body.invoice.id}`, { headers: { cookie } })
    expect(detail.status).toBe(200)
  })
})

afterAll(() => {
  // Leave ADMIN_PASSWORD as tests set it; other suites also assign it.
})
