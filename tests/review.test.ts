/**
 * Regression tests for Arc payment detection, settlement safety, and verify semantics.
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { migrate, sql } from '../server/db'
import { hashToken } from '../server/keys'
import { resolveChain } from '../server/chains'
import { mergePaymentTransfers, assertSuccessfulReceipt, type RawTransferLog } from '../server/rpc'
import { createInvoice, expireDueInvoices, mustGetInvoice } from '../server/invoices'
import {
  ingestPayment,
  recordPayment,
  verifyPaymentQuery,
  simulatePayment,
  creditBalanceFallback,
  recoverDetectedPayments,
  recordUnmatchedPayment,
} from '../server/payments'
import { processPendingSweeps, sweepChainSupported } from '../server/dispatcher'
import { loadWatchInvoices, reconcileInvoiceBalance, tick } from '../server/watcher'
import { withGasMargin } from '../server/gas'
import { config } from '../server/config'
import { buildApi } from '../server/api'
import { newId } from '../server/ids'
import { cancelInvoice, recomputeInvoice } from '../server/invoices'
import { emitEvent } from '../server/webhooks'
import { toMicro } from '../server/money'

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
    expect(result.verified).toBe(false)
    expect(result.payment_confirmed).toBe(true)
    expect(result.invoice_paid).toBe(false)
    expect(result.payment?.status).toBe('confirmed')
    expect(result.invoice?.status).toBe('open')

    const app = buildApi()
    const res = await app.request(`/v1/verify?tx_hash=${encodeURIComponent(paid!.payment.tx_hash ?? '')}`, {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      verified: boolean
      payment_confirmed: boolean
      invoice_paid: boolean
      payment_status: string
      payment_amount: string
    }
    expect(body.verified).toBe(false)
    expect(body.payment_confirmed).toBe(true)
    expect(body.invoice_paid).toBe(false)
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
    expect(sweeps[0]?.status).toBe('legacy_hold')
    expect(String(sweeps[0]?.error ?? '')).toContain('unsupported')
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

describe('round 2 review regressions', () => {
  test('H1: five or more legacy sweeps do not starve an Arc sweep', async () => {
    for (let i = 0; i < 6; i += 1) {
      const { invoice } = await createInvoice({ amount: '1.00' })
      const paymentId = newId('pay')
      await sql`
        insert into payments (id, invoice_id, chain_id, asset, amount_micro, tx_hash, log_index, status)
        values (${paymentId}, ${invoice.id}, 8453, 'USDC', '1000000', ${`0xlegacystarve${i}${Date.now()}`}, 0, 'confirmed')
      `
      await sql`
        insert into sweeps (id, invoice_id, source_chain_id, amount_micro, status, created_at)
        values (${`swp_${paymentId}`}, ${invoice.id}, 8453, '1000000', 'pending', now() - interval '1 hour')
      `
    }

    const { invoice } = await createInvoice({ amount: '2.00' })
    const paid = await simulatePayment(invoice.id, config.hub.chainId, 2_000_000n)
    expect(paid).not.toBeNull()
    await processPendingSweeps(5)
    const arcSweep = await sql`select status from sweeps where invoice_id = ${invoice.id}`
    expect(arcSweep[0]?.status).toBe('completed')
    const held = await sql`select count(*)::int as n from sweeps where status = 'legacy_hold' and source_chain_id = 8453`
    expect(Number(held[0]?.n ?? 0)).toBeGreaterThanOrEqual(6)
  })

  test('H2: same-balance fallback observations stay unique and in-flight sweeps do not double-credit', async () => {
    const { invoice } = await createInvoice({ amount: '5.00' })
    const first = await creditBalanceFallback({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      blockNumber: 100n,
      observationId: 'obs_a',
      readFinalizedBalance: async () => 5_000_000n,
    })
    expect(first?.payment.amount_micro.toString()).toBe('5000000')
    await processPendingSweeps(5)
    const swept = await sql`select status from payments where id = ${first!.payment.id}`
    expect(swept[0]?.status).toBe('swept')

    const second = await creditBalanceFallback({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      blockNumber: 200n,
      observationId: 'obs_b',
      readFinalizedBalance: async () => 5_000_000n,
    })
    expect(second?.payment.tx_hash).not.toBe(first?.payment.tx_hash)
    expect(second?.payment.id).not.toBe(first?.payment.id)

    const inflight = await createInvoice({ amount: '3.00' })
    const confirmed = await simulatePayment(inflight.invoice.id, config.hub.chainId, 3_000_000n)
    expect(confirmed).not.toBeNull()
    const blocked = await creditBalanceFallback({
      invoiceId: inflight.invoice.id,
      chainId: config.hub.chainId,
      blockNumber: 300n,
      observationId: 'obs_c',
      readFinalizedBalance: async () => 3_000_000n,
    })
    expect(blocked).toBeNull()
    const payments = await sql`select id from payments where invoice_id = ${inflight.invoice.id}`
    expect(payments).toHaveLength(1)
  })

  test('H3: late payment on a cancelled invoice stays unmatched and is not swept', async () => {
    const { invoice } = await createInvoice({ amount: '4.00' })
    await cancelInvoice(invoice.id)
    const result = await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 4_000_000n,
      txHash: `0xcancelled${Date.now()}`,
      logIndex: 0,
    })
    expect(result).toBeNull()
    const payments = await sql`select status from payments where invoice_id = ${invoice.id}`
    expect(payments[0]?.status).toBe('unmatched')
    const sweeps = await sql`select id from sweeps where invoice_id = ${invoice.id}`
    expect(sweeps).toHaveLength(0)
    const events = await sql`select type from events where type = 'payment.unmatched' and payload::text like ${'%' + invoice.id + '%'}`
    expect(events.length).toBeGreaterThan(0)
    expect((await mustGetInvoice(invoice.id)).status).toBe('cancelled')
  })

  test('M1: two ERC-20 transfers to the same deposit in one tx credit both amounts', async () => {
    const merged = mergePaymentTransfers(
      arc,
      [
        raw({ txHash: '0xmulti', value: 3_000_000n, source: 'erc20', logIndex: 1 }),
        raw({ txHash: '0xmulti', value: 4_000_000n, source: 'erc20', logIndex: 2 }),
      ],
      [
        raw({ txHash: '0xmulti', value: 3n * 10n ** 18n, source: 'native', logIndex: 3 }),
        raw({ txHash: '0xmulti', value: 4n * 10n ** 18n, source: 'native', logIndex: 4 }),
      ],
    )
    expect(merged).toHaveLength(2)
    expect(merged.reduce((sum, row) => sum + row.value, 0n)).toBe(7_000_000n)

    const { invoice } = await createInvoice({ amount: '7.00' })
    const multiTx = `0xmultiinvoice${Date.now()}`
    await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 3_000_000n,
      txHash: multiTx,
      logIndex: 1,
    })
    const second = await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 4_000_000n,
      txHash: multiTx,
      logIndex: 2,
    })
    expect(second?.invoice.status).toBe('paid')
    expect(toMicro(second!.invoice.amount_paid_micro)).toBe(7_000_000n)
  })

  test('M3: watcher tick recovers a stale detected payment', async () => {
    const { invoice } = await createInvoice({ amount: '1.50' })
    const inserted = await recordPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 1_500_000n,
      txHash: `0xstale${Date.now()}`,
      logIndex: 0,
      blockNumber: 12n,
    })
    expect(inserted?.status).toBe('detected')
    const recovered = await recoverDetectedPayments({ [config.hub.chainId]: 20n })
    expect(recovered).toBeGreaterThan(0)
    expect((await mustGetInvoice(invoice.id)).status).toBe('paid')

    const again = await createInvoice({ amount: '1.25' })
    await recordPayment({
      invoiceId: again.invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 1_250_000n,
      txHash: `0xtick${Date.now()}`,
      logIndex: 0,
      blockNumber: 8n,
    })
    await tick()
    expect((await mustGetInvoice(again.invoice.id)).status).toBe('paid')
  })

  test('tx-scoped emitEvent rolls back with the transaction', async () => {
    const marker = `rollback-${Date.now()}`
    try {
      await sql.begin(async (tx) => {
        await emitEvent('invoice.paid', marker, { marker }, tx as typeof sql)
        throw new Error('force rollback')
      })
    } catch (error) {
      expect(error instanceof Error && error.message === 'force rollback').toBe(true)
    }
    const rows = await sql`select id from events where object_id = ${marker}`
    expect(rows).toHaveLength(0)

    const { invoice } = await createInvoice({ amount: '1.00' })
    await sql`
      insert into payments (id, invoice_id, chain_id, asset, amount_micro, tx_hash, log_index, status)
      values (${newId('pay')}, ${invoice.id}, ${config.hub.chainId}, 'USDC', '1000000', ${`0xevt${Date.now()}`}, 0, 'confirmed')
    `
    try {
      await sql.begin(async (tx) => {
        await recomputeInvoice(invoice.id, tx as typeof sql)
        throw new Error('force rollback')
      })
    } catch {
      /* expected */
    }
    const paidEvents = await sql`select id from events where object_id = ${invoice.id} and type = 'invoice.paid'`
    expect(paidEvents).toHaveLength(0)
    expect((await mustGetInvoice(invoice.id)).status).toBe('open')
  })
})

describe('round 2 fallback and recovery regressions', () => {
  test('High 1: unfinalized latest balance is not credited before the finalized log scan', async () => {
    const { invoice } = await createInvoice({ amount: '5.00' })
    const finalized = 50n
    await reconcileInvoiceBalance(arc, invoice, finalized, async (_address, atBlock) => {
      // Deposit is visible at latest, but not yet at the finalized height.
      return atBlock === finalized ? 0n : 5_000_000n
    })
    let payments = await sql`select id, amount_micro, status from payments where invoice_id = ${invoice.id}`
    expect(payments).toHaveLength(0)

    const scanned = await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 5_000_000n,
      txHash: `0xfinalized${Date.now()}`,
      logIndex: 0,
      blockNumber: finalized,
    })
    expect(scanned?.invoice.status).toBe('paid')
    payments = await sql`select id from payments where invoice_id = ${invoice.id}`
    expect(payments).toHaveLength(1)
    expect(toMicro((await mustGetInvoice(invoice.id)).amount_paid_micro)).toBe(5_000_000n)
  })

  test('High 2: a sweep completing before the locked balance re-read does not double-credit', async () => {
    const { invoice } = await createInvoice({ amount: '4.00' })
    const paid = await simulatePayment(invoice.id, config.hub.chainId, 4_000_000n)
    expect(paid).not.toBeNull()

    let onchain = 4_000_000n
    const credited = await creditBalanceFallback({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      blockNumber: 80n,
      observationId: 'race_obs',
      readFinalizedBalance: async () => {
        // Sweep finishes after fallback started but before the locked re-read returns.
        await processPendingSweeps(5)
        onchain = 0n
        return onchain
      },
    })
    // In-flight sweep is skipped; after completion the next locked read sees 0.
    expect(credited).toBeNull()
    await processPendingSweeps(5)
    onchain = 0n
    const afterSweep = await creditBalanceFallback({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      blockNumber: 81n,
      observationId: 'race_obs_2',
      readFinalizedBalance: async () => onchain,
    })
    expect(afterSweep).toBeNull()
    const payments = await sql`select amount_micro, status from payments where invoice_id = ${invoice.id}`
    expect(payments).toHaveLength(1)
    expect(payments[0]?.status).toBe('swept')
    expect(toMicro((await mustGetInvoice(invoice.id)).amount_paid_micro)).toBe(4_000_000n)
  })

  test('Medium 1: cancelled invoice fallback records one unmatched delta across polls', async () => {
    const { invoice } = await createInvoice({ amount: '2.00' })
    await cancelInvoice(invoice.id)
    for (let i = 0; i < 3; i += 1) {
      await reconcileInvoiceBalance(arc, { ...invoice, status: 'cancelled' }, 90n, async () => 2_000_000n)
    }
    const payments = await sql`select status, amount_micro from payments where invoice_id = ${invoice.id}`
    expect(payments).toHaveLength(1)
    expect(payments[0]?.status).toBe('unmatched')
    expect(String(payments[0]?.amount_micro)).toBe('2000000')
    const events = await sql`select id from events where type = 'payment.unmatched' and payload::text like ${'%' + invoice.id + '%'}`
    expect(events).toHaveLength(1)
  })

  test('Medium 2: null block_number is not auto-confirmed; cancelled recovery emits unmatched', async () => {
    const open = await createInvoice({ amount: '1.00' })
    const unnumbered = await recordPayment({
      invoiceId: open.invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 1_000_000n,
      txHash: `0xnominute${Date.now()}`,
      logIndex: 0,
      blockNumber: null,
    })
    expect(unnumbered?.status).toBe('detected')
    await recoverDetectedPayments({ [config.hub.chainId]: 100n })
    const still = await sql`select status from payments where id = ${unnumbered!.id}`
    expect(still[0]?.status).toBe('detected')
    expect((await mustGetInvoice(open.invoice.id)).status).toBe('open')

    const cancelled = await createInvoice({ amount: '1.00' })
    const detected = await recordPayment({
      invoiceId: cancelled.invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 1_000_000n,
      txHash: `0xcancelrecover${Date.now()}`,
      logIndex: 0,
      blockNumber: 10n,
    })
    await cancelInvoice(cancelled.invoice.id)
    await recoverDetectedPayments({ [config.hub.chainId]: 20n })
    const row = await sql`select status from payments where id = ${detected!.id}`
    expect(row[0]?.status).toBe('unmatched')
    const events = await sql`select id from events where type = 'payment.unmatched' and object_id = ${detected!.id}`
    expect(events).toHaveLength(1)
    const sweeps = await sql`select id from sweeps where invoice_id = ${cancelled.invoice.id}`
    expect(sweeps).toHaveLength(0)
  })

  test('Medium 3: duplicate unmatched insert emits payment.unmatched only once', async () => {
    const { invoice } = await createInvoice({ amount: '1.00' })
    await cancelInvoice(invoice.id)
    const input = {
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 1_000_000n,
      txHash: `0xdupunmatch${Date.now()}`,
      logIndex: 0,
    }
    const [first, second] = await Promise.all([recordUnmatchedPayment(input), recordUnmatchedPayment(input)])
    expect(first?.id).toBe(second?.id)
    const payments = await sql`select id from payments where invoice_id = ${invoice.id}`
    expect(payments).toHaveLength(1)
    const events = await sql`select id from events where type = 'payment.unmatched' and object_id = ${first!.id}`
    expect(events).toHaveLength(1)
  })

  test('Round 3 High: sweep after finalizedBlock does not double-credit an active invoice', async () => {
    const { invoice } = await createInvoice({ amount: '4.00' })
    const paid = await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 4_000_000n,
      txHash: `0xsweepgap${Date.now()}`,
      logIndex: 0,
      blockNumber: 90n,
    })
    expect(paid?.invoice.status).toBe('paid')
    await processPendingSweeps(5)

    const finalizedBlock = 100n
    const sweepBlock = 120n
    await sql`update payments set status = 'swept', swept_block_number = ${sweepBlock.toString()} where invoice_id = ${invoice.id}`
    await sql`update sweeps set status = 'completed', block_number = ${sweepBlock.toString()} where invoice_id = ${invoice.id}`

    const credited = await creditBalanceFallback({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      blockNumber: finalizedBlock,
      observationId: 'gap_active',
      // At finalizedBlock the sweep has not landed yet, so the deposit is still on-chain.
      readFinalizedBalance: async () => 4_000_000n,
    })
    expect(credited).toBeNull()
    const payments = await sql`select status, amount_micro from payments where invoice_id = ${invoice.id}`
    expect(payments).toHaveLength(1)
    expect(payments[0]?.status).toBe('swept')
    const sweeps = await sql`select id from sweeps where invoice_id = ${invoice.id}`
    expect(sweeps).toHaveLength(1)
    const after = await mustGetInvoice(invoice.id)
    expect(after.status).toBe('paid')
    expect(toMicro(after.amount_paid_micro)).toBe(4_000_000n)
  })

  test('Round 3 Medium: cancelled invoice does not record a false unmatched row after a later sweep', async () => {
    const { invoice } = await createInvoice({ amount: '10.00' })
    const partial = await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 3_000_000n,
      txHash: `0xcancelgap${Date.now()}`,
      logIndex: 0,
      blockNumber: 90n,
    })
    expect(partial?.invoice.status).toBe('open')
    await processPendingSweeps(5)
    await cancelInvoice(invoice.id)

    const finalizedBlock = 100n
    const sweepBlock = 120n
    await sql`update payments set status = 'swept', swept_block_number = ${sweepBlock.toString()} where invoice_id = ${invoice.id}`
    await sql`update sweeps set status = 'completed', block_number = ${sweepBlock.toString()} where invoice_id = ${invoice.id}`

    await reconcileInvoiceBalance(arc, { ...(await mustGetInvoice(invoice.id)), status: 'cancelled' }, finalizedBlock, async () => 3_000_000n)

    const unmatched = await sql`select id from payments where invoice_id = ${invoice.id} and status = 'unmatched'`
    expect(unmatched).toHaveLength(0)
    const events = await sql`select id from events where type = 'payment.unmatched' and payload::text like ${'%' + invoice.id + '%'}`
    expect(events).toHaveLength(0)
    const payments = await sql`select id from payments where invoice_id = ${invoice.id}`
    expect(payments).toHaveLength(1)
  })

  test('Round 4: old null-block sweep does not under-credit a later missed deposit', async () => {
    const { invoice } = await createInvoice({ amount: '10.00' })
    const oldPaymentId = newId('pay')
    await sql`
      insert into payments (id, invoice_id, chain_id, asset, amount_micro, tx_hash, log_index, status, swept_block_number)
      values (${oldPaymentId}, ${invoice.id}, ${config.hub.chainId}, 'USDC', '3000000', ${`0xoldsweep${Date.now()}`}, 0, 'swept', null)
    `
    await sql`
      insert into sweeps (id, invoice_id, source_chain_id, amount_micro, status, tx_hashes, updated_at)
      values (${`swp_${oldPaymentId}`}, ${invoice.id}, ${config.hub.chainId}, '3000000', 'completed', '["0xlive"]'::jsonb, now() - interval '2 hours')
    `
    await sql`update invoices set amount_paid_micro = 3000000, status = 'open' where id = ${invoice.id}`

    const credited = await creditBalanceFallback({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      blockNumber: 200n,
      observationId: 'later_missed',
      readFinalizedBalance: async () => 7_000_000n,
    })
    expect(credited?.payment.amount_micro.toString()).toBe('7000000')
    expect(toMicro((await mustGetInvoice(invoice.id)).amount_paid_micro)).toBe(10_000_000n)
    expect((await mustGetInvoice(invoice.id)).status).toBe('paid')
  })

  test('Round 4: cancelled invoice records the full later missed deposit after an old null-block sweep', async () => {
    const { invoice } = await createInvoice({ amount: '10.00' })
    await cancelInvoice(invoice.id)
    const oldPaymentId = newId('pay')
    await sql`
      insert into payments (id, invoice_id, chain_id, asset, amount_micro, tx_hash, log_index, status, swept_block_number)
      values (${oldPaymentId}, ${invoice.id}, ${config.hub.chainId}, 'USDC', '3000000', ${`0xoldcancel${Date.now()}`}, 0, 'swept', null)
    `
    await sql`
      insert into sweeps (id, invoice_id, source_chain_id, amount_micro, status, tx_hashes, updated_at)
      values (${`swp_${oldPaymentId}`}, ${invoice.id}, ${config.hub.chainId}, '3000000', 'completed', '["0xlive"]'::jsonb, now() - interval '2 hours')
    `

    await reconcileInvoiceBalance(arc, await mustGetInvoice(invoice.id), 200n, async () => 7_000_000n)
    const unmatched = await sql`select amount_micro from payments where invoice_id = ${invoice.id} and status = 'unmatched'`
    expect(unmatched).toHaveLength(1)
    expect(String(unmatched[0]?.amount_micro)).toBe('7000000')
  })

  test('Round 4: a recent live null-block sweep still avoids double-credit', async () => {
    const { invoice } = await createInvoice({ amount: '4.00' })
    const paid = await ingestPayment({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      amountMicro: 4_000_000n,
      txHash: `0xrecentnull${Date.now()}`,
      logIndex: 0,
      blockNumber: 90n,
    })
    expect(paid?.invoice.status).toBe('paid')
    await sql`
      update payments
      set status = 'swept', swept_block_number = null
      where id = ${paid!.payment.id}
    `
    await sql`
      update sweeps
      set status = 'completed', block_number = null, tx_hashes = '["0xlive"]'::jsonb, updated_at = now()
      where id = ${`swp_${paid!.payment.id}`}
    `

    const credited = await creditBalanceFallback({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      blockNumber: 100n,
      observationId: 'recent_null',
      readFinalizedBalance: async () => 4_000_000n,
    })
    expect(credited).toBeNull()
    const payments = await sql`select id from payments where invoice_id = ${invoice.id}`
    expect(payments).toHaveLength(1)
    expect((await mustGetInvoice(invoice.id)).status).toBe('paid')
  })

  test('Low: fallback created flag follows a real insert, not detected status', async () => {
    const { invoice } = await createInvoice({ amount: '1.00' })
    const first = await creditBalanceFallback({
      invoiceId: invoice.id,
      chainId: config.hub.chainId,
      blockNumber: 12n,
      observationId: 'created_obs',
      readFinalizedBalance: async () => 1_000_000n,
    })
    expect(first).not.toBeNull()
    const detectedEvents = await sql`select id from events where type = 'payment.detected' and object_id = ${first!.payment.id}`
    expect(detectedEvents).toHaveLength(1)
  })
})
