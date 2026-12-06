import { config } from './config'
import { sql } from './db'
import { newId } from './ids'
import { emitEvent } from './webhooks'
import { recomputeInvoice } from './invoices'
import { toMicro } from './money'
import { getChainById } from './chains'
import type { InvoiceRow, PaymentRow } from './types'

export interface RecordPaymentInput {
  invoiceId: string
  chainId: number
  amountMicro: bigint
  txHash: string
  logIndex?: number
  blockNumber?: bigint | null
  fromAddress?: string | null
}

/** Insert a detected payment (deduped by chain + tx + log). Returns the new row or null. */
export async function recordPayment(input: RecordPaymentInput): Promise<PaymentRow | null> {
  const rows = await sql`
    insert into payments (id, invoice_id, chain_id, asset, amount_micro, tx_hash, log_index, block_number, from_address, status)
    values (
      ${newId('pay')}, ${input.invoiceId}, ${input.chainId}, 'USDC', ${input.amountMicro.toString()},
      ${input.txHash}, ${input.logIndex ?? 0}, ${input.blockNumber === undefined || input.blockNumber === null ? null : input.blockNumber.toString()},
      ${input.fromAddress ?? null}, 'detected'
    )
    on conflict (chain_id, tx_hash, log_index) do nothing
    returning *
  `
  const row = rows[0] as PaymentRow | undefined
  if (!row) return null

  await emitEvent('payment.detected', row.id, {
    invoice_id: input.invoiceId,
    chain_id: input.chainId,
    chain: getChainById(input.chainId)?.name ?? String(input.chainId),
    amount: input.amountMicro.toString(),
    tx_hash: input.txHash,
  })
  return row
}

export interface ConfirmPaymentResult {
  payment: PaymentRow
  invoice: InvoiceRow
}

/**
 * Confirm a detected payment, enqueue a sweep for its chain, and recompute the
 * invoice. Idempotent: confirming an already-confirmed payment returns null.
 */
export async function confirmPayment(paymentId: string): Promise<ConfirmPaymentResult | null> {
  const rows = await sql`
    update payments
    set status = 'confirmed', confirmations = ${config.confirmations}, confirmed_at = now()
    where id = ${paymentId} and status = 'detected'
    returning *
  `
  const payment = rows[0] as PaymentRow | undefined
  if (!payment) return null

  await sql`
    insert into sweeps (id, invoice_id, source_chain_id, amount_micro, status)
    values (${'swp_' + payment.id}, ${payment.invoice_id}, ${payment.chain_id}, ${payment.amount_micro.toString()}, 'pending')
    on conflict (id) do nothing
  `

  const invoice = await recomputeInvoice(payment.invoice_id)

  await emitEvent('payment.confirmed', payment.id, {
    invoice_id: payment.invoice_id,
    chain_id: payment.chain_id,
    chain: getChainById(payment.chain_id)?.name ?? String(payment.chain_id),
    amount: payment.amount_micro.toString(),
    tx_hash: payment.tx_hash,
    invoice_status: invoice.status,
  })

  return { payment, invoice }
}

/** Demo helper: record and immediately confirm a simulated payment. */
export async function simulatePayment(
  invoiceId: string,
  chainId: number,
  amountMicro: bigint,
  fromAddress = '0x000000000000000000000000000000000000dEaD',
): Promise<ConfirmPaymentResult | null> {
  const payment = await recordPayment({
    invoiceId,
    chainId,
    amountMicro,
    txHash: `sim_${newId('tx')}`,
    logIndex: 0,
    blockNumber: null,
    fromAddress,
  })
  if (!payment) return null
  return confirmPayment(payment.id)
}

export async function listPaymentsForInvoice(invoiceId: string): Promise<PaymentRow[]> {
  const rows = await sql`select * from payments where invoice_id = ${invoiceId} order by detected_at desc`
  return rows as PaymentRow[]
}

export async function totalConfirmed(invoiceId: string): Promise<bigint> {
  const rows = await sql`
    select coalesce(sum(amount_micro), 0)::text as total
    from payments where invoice_id = ${invoiceId} and status in ('confirmed', 'swept')
  `
  return toMicro(rows[0]?.total ?? '0')
}
