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

function chainLabel(chainId: number): { chain_id: number; chain: string; chain_key: string } {
  const chain = getChainById(chainId)
  return {
    chain_id: chainId,
    chain: chain?.name ?? String(chainId),
    chain_key: chain?.key ?? String(chainId),
  }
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
    ...chainLabel(input.chainId),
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

  await sql`
    update invoices
    set source_chain_id = coalesce(source_chain_id, ${payment.chain_id}),
        payer_address = coalesce(payer_address, ${payment.from_address}),
        payment_tx_hash = coalesce(payment_tx_hash, ${payment.tx_hash}),
        updated_at = now()
    where id = ${payment.invoice_id}
  `

  const invoice = await recomputeInvoice(payment.invoice_id)

  await emitEvent('payment.confirmed', payment.id, {
    invoice_id: payment.invoice_id,
    ...chainLabel(payment.chain_id),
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

export async function findPaymentsByTxHash(txHash: string): Promise<PaymentRow[]> {
  const rows = await sql`select * from payments where lower(tx_hash) = ${txHash.toLowerCase()} order by detected_at desc`
  return rows as PaymentRow[]
}

export interface PaymentVerification {
  query: string
  match: 'invoice' | 'tx_hash' | null
  verified: boolean
  invoice: InvoiceRow | null
  payments: PaymentRow[]
}

/**
 * Look up an invoice by id or a payment by tx hash and report whether the
 * invoice is paid/overpaid. Used by the dashboard widget and GET /v1/verify.
 */
export async function verifyPaymentQuery(query: string): Promise<PaymentVerification> {
  const q = query.trim()
  if (!q) return { query: q, match: null, verified: false, invoice: null, payments: [] }

  if (q.startsWith('inv_')) {
    const rows = await sql`select * from invoices where id = ${q} limit 1`
    const invoice = (rows[0] as InvoiceRow | undefined) ?? null
    const payments = invoice ? await listPaymentsForInvoice(invoice.id) : []
    return {
      query: q,
      match: invoice ? 'invoice' : null,
      verified: invoice?.status === 'paid' || invoice?.status === 'overpaid',
      invoice,
      payments,
    }
  }

  const payments = await findPaymentsByTxHash(q)
  const first = payments[0]
  if (!first) return { query: q, match: null, verified: false, invoice: null, payments: [] }
  const invoiceRows = await sql`select * from invoices where id = ${first.invoice_id} limit 1`
  const invoice = (invoiceRows[0] as InvoiceRow | undefined) ?? null
  return {
    query: q,
    match: 'tx_hash',
    verified: invoice?.status === 'paid' || invoice?.status === 'overpaid',
    invoice,
    payments,
  }
}

export async function totalConfirmed(invoiceId: string): Promise<bigint> {
  const rows = await sql`
    select coalesce(sum(amount_micro), 0)::text as total
    from payments where invoice_id = ${invoiceId} and status in ('confirmed', 'swept')
  `
  return toMicro(rows[0]?.total ?? '0')
}
