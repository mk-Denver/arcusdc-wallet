/**
 * Regression tests for Arc payment detection, settlement safety, and verify semantics.
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { migrate, sql } from '../server/db'
import { hashToken } from '../server/keys'
import { resolveChain } from '../server/chains'
import { mergePaymentTransfers, assertSuccessfulReceipt, type RawTransferLog } from '../server/rpc'
import { createInvoice, expireDueInvoices, mustGetInvoice } from '../server/invoices'
import { ingestPayment, recordPayment, verifyPaymentQuery, simulatePayment } from '../server/payments'
import { processPendingSweeps, sweepChainSupported } from '../server/dispatcher'
import { loadWatchInvoices } from '../server/watcher'
import { withGasMargin } from '../server/gas'
import { config } from '../server/config'
import { buildApi } from '../server/api'
import { newId } from '../server/ids'

const SECRET = 'sk_test_review_findings'
const arc = resolveChain('arc', 'testnet')
const DEPOSIT = '0x1111111111111111111111111111111111111111'
const PAYER = '0x2222222222222222222222222222222222222222'

function raw(partial: Partial<RawTransferLog> & Pick<RawTransferLog, 'txHash' | 'value' | 'source'>): RawTransferLog {
  return {
    logIndex: partial.logIndex ?? 0,
    blockNumber: partial.blockNumber ?? 10n,
    from: (partial.from ?? PAYER) as RawTransferLog['from'],
    to: (partial.to ?? DEPOSIT) as RawTransferLog['to'],
    txHash: partial.txHash,
    value: partial.value,
    source: partial.source,
  }
}

beforeAll(async () => {
  await migrate()
  await sql`
    insert into api_keys (id, kind, key_hash, key_prefix, label)
    values ('key_review_secret', 'secret', ${hashToken(SECRET)}, ${SECRET.slice(0, 12)}, 'review test')
    on conflict (key_hash) do nothing
  `
})

describe('native USDC log detection and deduping', () => {
  test('scales native 18-decimal transfers to micro-USDC', () => {
    const merged = mergePaymentTransfers(arc, [], [
      raw({ txHash: '0xaaa', value: 10n ** 18n, source: 'native', logIndex: 3 }),
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.value).toBe(1_000_000n)
  })

  test('drops the native log when the same tx already has an ERC-20 transfer to the recipient', () => {
    const merged = mergePaymentTransfers(
      arc,
      [raw({ txHash: '0xbbb', value: 2_000_000n, source: 'erc20', logIndex: 1 })],
      [raw({ txHash: '0xbbb', value: 2n * 10n ** 18n, source: 'native', logIndex: 2 })],
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]?.value).toBe(2_000_000n)
    expect(merged[0]?.logIndex).toBe(1)
  })

  test('keeps a native-only send that has no ERC-20 log', () => {
    const merged = mergePaymentTransfers(
      arc,
      [raw({ txHash: '0xccc', value: 1_000_000n, source: 'erc20' })],
      [raw({ txHash: '0xddd', value: 3n * 10n ** 18n, source: 'native' })],
    )
    expect(merged.map((row) => row.txHash).sort()).toEqual(['0xccc', '0xddd'])
    expect(merged.find((row) => row.txHash === '0xddd')?.value).toBe(3_000_000n)
  })
})

describe('reverted sweep and payout receipts', () => {
  test('throws when a receipt status is reverted', () => {
    expect(() => assertSuccessfulReceipt({ status: 'success' }, 'sweep', '0x1')).not.toThrow()
    expect(() => assertSuccessfulReceipt({ status: 'reverted' }, 'sweep', '0xabc')).toThrow(/sweep transaction 0xabc reverted/)
    expect(() => assertSuccessfulReceipt({ status: 'reverted' }, 'payout', '0xdef')).toThrow(/payout transaction 0xdef reverted/)
  })
})

describe('detected-state retry recovery', () => {
  test('ingestPayment confirms a row left in detected', async () => {
    const { invoice } = await createInvoice({ amount: '5.00', description: 'detected retry' })
    const txHash = `0xdetected${Date.now()}`
    const inserted = await recordPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 5_000_000n,
      txHash,
      logIndex: 0,
    })
    expect(inserted?.status).toBe('detected')

    const recovered = await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 5_000_000n,
      txHash,
      logIndex: 0,
    })
    expect(recovered?.payment.status).toBe('confirmed')
    expect(recovered?.invoice.status).toBe('paid')

    const rows = await sql`select status from payments where id = ${inserted!.id}`
    expect(rows[0]?.status).toBe('confirmed')
  })
})

describe('expiry grace window', () => {
  test('recently expired invoices stay in the watch set', async () => {
    const { invoice } = await createInvoice({ amount: '1.00', expiresInSeconds: 60 })
    await sql`update invoices set expires_at = now() - interval '30 seconds' where id = ${invoice.id}`
    await expireDueInvoices()
    expect((await mustGetInvoice(invoice.id)).status).toBe('expired')

    const watched = await loadWatchInvoices()
    expect(watched.some((row) => row.id === invoice.id)).toBe(true)

    const late = await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 1_000_000n,
      txHash: `0xlate${Date.now()}`,
      logIndex: 0,
    })
    expect(late?.invoice.status).toBe('paid')
  })
})

describe('/v1/verify tx-hash semantics', () => {
  test('does not treat a detected payment as verified', async () => {
    const { invoice } = await createInvoice({ amount: '8.00' })
    const txHash = `0xunconfirmed${Date.now()}`
    await recordPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 8_000_000n,
      txHash,
      logIndex: 0,
    })
    const result = await verifyPaymentQuery(txHash)
    expect(result.match).toBe('tx_hash')
    expect(result.verified).toBe(false)
    expect(result.payment?.status).toBe('detected')
    expect(result.payment?.amount_micro.toString()).toBe('8000000')
  })

  test('reports confirmed partial payments by payment status and amount', async () => {
    const { invoice } = await createInvoice({ amount: '10.00' })
    const paid = await simulatePayment(invoice.id, config.hub.chainId, 4_000_000n)
    expect(paid?.invoice.status).toBe('open')
    const result = await verifyPaymentQuery(paid!.payment.tx_hash ?? '')
    expect(result.match).toBe('tx_hash')
    expect(result.verified).toBe(true)
    expect(result.payment?.status).toBe('confirmed')
    expect(result.invoice?.status).toBe('open')

    const app = buildApi()
    const res = await app.request(`/v1/verify?tx_hash=${encodeURIComponent(paid!.payment.tx_hash ?? '')}`, {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { verified: boolean; payment_status: string; payment_amount: string }
    expect(body.verified).toBe(true)
    expect(body.payment_status).toBe('confirmed')
    expect(body.payment_amount).toBe('4')
  })
})

describe('legacy-chain sweep skipping', () => {
  test('skips pending sweeps for unknown chains without marking them failed', async () => {
    expect(sweepChainSupported(8453)).toBe(false)
    expect(sweepChainSupported(config.hub.chainId)).toBe(true)

    const { invoice } = await createInvoice({ amount: '1.00' })
    const paymentId = newId('pay')
    await sql`
      insert into payments (id, invoice_id, chain_id, asset, amount_micro, tx_hash, log_index, status)
      values (${paymentId}, ${invoice.id}, 8453, 'USDC', '1000000', ${`0xlegacy${Date.now()}`}, 0, 'confirmed')
    `
    const sweepId = `swp_${paymentId}`
    await sql`
      insert into sweeps (id, invoice_id, source_chain_id, amount_micro, status)
      values (${sweepId}, ${invoice.id}, 8453, '1000000', 'pending')
    `

    await processPendingSweeps(20)
    const sweeps = await sql`select status, error from sweeps where id = ${sweepId}`
    expect(sweeps[0]?.status).toBe('pending')
    expect(String(sweeps[0]?.error ?? '')).toContain('unsupported chain 8453')
    const payments = await sql`select status from payments where id = ${paymentId}`
    expect(payments[0]?.status).toBe('confirmed')
  })
})

describe('NaN delivery limits and gas margin', () => {
  test('list deliveries accepts a non-numeric limit', async () => {
    const app = buildApi()
    const res = await app.request('/v1/webhooks/deliveries?limit=foo', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: unknown[] }
    expect(Array.isArray(body.data)).toBe(true)
  })

  test('adds a safety margin to estimated gas', () => {
    expect(withGasMargin(100_000n)).toBe(120_000n)
  })
})
