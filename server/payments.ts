import { config } from './config'
import { sql } from './db'
import { newId } from './ids'
import { emitEvent } from './webhooks'
import { recomputeInvoice } from './invoices'
import { toMicro } from './money'
import { getChainById } from './chains'
import type { InvoiceRow, PaymentRow } from './types'

type SqlClient = typeof sql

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

async function findExistingPayment(db: SqlClient, input: RecordPaymentInput): Promise<PaymentRow | null> {
  const logIndex = input.logIndex ?? 0
  const byLog = await db`
    select * from payments
    where chain_id = ${input.chainId} and tx_hash = ${input.txHash} and log_index = ${logIndex}
    limit 1
  `
  if (byLog[0]) return byLog[0] as PaymentRow

  // Same tx + invoice is the native/ERC-20 dual-log case on Arc.
  const byTx = await db`
    select * from payments
    where chain_id = ${input.chainId}
      and lower(tx_hash) = ${input.txHash.toLowerCase()}
      and invoice_id = ${input.invoiceId}
    limit 1
  `
  return (byTx[0] as PaymentRow | undefined) ?? null
}

/** Insert a detected payment (deduped by chain + tx + log, and by tx + invoice). */
export async function recordPayment(input: RecordPaymentInput, db: SqlClient = sql): Promise<PaymentRow | null> {
  const existing = await findExistingPayment(db, input)
  if (existing) return existing.status === 'detected' ? existing : null

  const rows = await db`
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
  if (!row) {
    const raced = await findExistingPayment(db, input)
    return raced?.status === 'detected' ? raced : null
  }

  if (db === sql) {
    await emitEvent('payment.detected', row.id, {
      invoice_id: input.invoiceId,
      ...chainLabel(input.chainId),
      amount: input.amountMicro.toString(),
      tx_hash: input.txHash,
    })
  }
  return row
}

export interface ConfirmPaymentResult {
  payment: PaymentRow
  invoice: InvoiceRow
}

async function confirmPaymentInTx(db: SqlClient, paymentId: string): Promise<ConfirmPaymentResult | null> {
  const rows = await db`
    update payments
    set status = 'confirmed', confirmations = ${config.confirmations}, confirmed_at = now()
    where id = ${paymentId} and status = 'detected'
    returning *
  `
  const payment = rows[0] as PaymentRow | undefined
  if (!payment) return null

  await db`
    insert into sweeps (id, invoice_id, source_chain_id, amount_micro, status)
    values (${'swp_' + payment.id}, ${payment.invoice_id}, ${payment.chain_id}, ${payment.amount_micro.toString()}, 'pending')
    on conflict (id) do nothing
  `

  await db`
    update invoices
    set source_chain_id = coalesce(source_chain_id, ${payment.chain_id}),
        payer_address = coalesce(payer_address, ${payment.from_address}),
        payment_tx_hash = coalesce(payment_tx_hash, ${payment.tx_hash}),
        updated_at = now()
    where id = ${payment.invoice_id}
  `

  const invoice = await recomputeInvoice(payment.invoice_id, db)
  return { payment, invoice }
}

/**
 * Confirm a detected payment, enqueue a sweep for its chain, and recompute the
 * invoice. Idempotent: confirming an already-confirmed payment returns null.
 */
export async function confirmPayment(paymentId: string): Promise<ConfirmPaymentResult | null> {
  const result = await sql.begin(async (tx) => confirmPaymentInTx(tx as SqlClient, paymentId))
  if (!result) return null

  await emitEvent('payment.confirmed', result.payment.id, {
    invoice_id: result.payment.invoice_id,
    ...chainLabel(result.payment.chain_id),
    amount: result.payment.amount_micro.toString(),
    tx_hash: result.payment.tx_hash,
    invoice_status: result.invoice.status,
  })

  return result
}

/**
 * Record and confirm in one transaction. Duplicate inserts still confirm a row
 * left in `detected`, so a crashed watcher retry cannot skip confirmation.
 */
export async function ingestPayment(input: RecordPaymentInput): Promise<ConfirmPaymentResult | null> {
  const outcome = await sql.begin(async (tx) => {
    const db = tx as SqlClient
    const before = await findExistingPayment(db, input)
    const payment = await recordPayment(input, db)
    if (!payment) return { created: false, result: null as ConfirmPaymentResult | null, payment: null as PaymentRow | null }
    const created = !before
    const result = await confirmPaymentInTx(db, payment.id)
    return { created, result, payment }
  })

  if (outcome.created && outcome.payment) {
    await emitEvent('payment.detected', outcome.payment.id, {
      invoice_id: input.invoiceId,
      ...chainLabel(input.chainId),
      amount: input.amountMicro.toString(),
      tx_hash: input.txHash,
    })
  }
  if (outcome.result) {
    await emitEvent('payment.confirmed', outcome.result.payment.id, {
      invoice_id: outcome.result.payment.invoice_id,
      ...chainLabel(outcome.result.payment.chain_id),
      amount: outcome.result.payment.amount_micro.toString(),
      tx_hash: outcome.result.payment.tx_hash,
      invoice_status: outcome.result.invoice.status,
    })
  }
  return outcome.result
}

/** Demo helper: record and immediately confirm a simulated payment. */
export async function simulatePayment(
  invoiceId: string,
  chainId: number,
  amountMicro: bigint,
  fromAddress = '0x000000000000000000000000000000000000dEaD',
): Promise<ConfirmPaymentResult | null> {
  return ingestPayment({
    invoiceId,
    chainId,
    amountMicro,
    txHash: `sim_${newId('tx')}`,
    logIndex: 0,
    blockNumber: null,
    fromAddress,
  })
}

export async function listPaymentsForInvoice(invoiceId: string): Promise<PaymentRow[]> {
  const rows = await sql`select * from payments where invoice_id = ${invoiceId} order by detected_at desc`
  return rows as PaymentRow[]
}

export async function findPaymentsByTxHash(txHash: string): Promise<PaymentRow[]> {
  const rows = await sql`select * from payments where lower(tx_hash) = ${txHash.toLowerCase()} order by detected_at desc`
  return rows as PaymentRow[]
}

export async function unsweptPaymentTotal(invoiceId: string): Promise<bigint> {
  const rows = await sql`
    select coalesce(sum(amount_micro), 0)::text as total
    from payments
    where invoice_id = ${invoiceId} and status in ('detected', 'confirmed', 'sweep_failed')
  `
  return toMicro(rows[0]?.total ?? '0')
}

export interface PaymentVerification {
  query: string
  match: 'invoice' | 'tx_hash' | null
  verified: boolean
  invoice: InvoiceRow | null
  payments: PaymentRow[]
  payment: PaymentRow | null
}

function paymentSettled(payment: PaymentRow | null): boolean {
  return payment?.status === 'confirmed' || payment?.status === 'swept'
}

/**
 * Look up an invoice by id or a payment by tx hash.
 * Tx-hash verification requires the matched payment itself to be confirmed or swept.
 */
export async function verifyPaymentQuery(query: string): Promise<PaymentVerification> {
  const q = query.trim()
  if (!q) return { query: q, match: null, verified: false, invoice: null, payments: [], payment: null }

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
      payment: payments[0] ?? null,
    }
  }

  const payments = await findPaymentsByTxHash(q)
  const first = payments[0] ?? null
  if (!first) return { query: q, match: null, verified: false, invoice: null, payments: [], payment: null }
  const invoiceRows = await sql`select * from invoices where id = ${first.invoice_id} limit 1`
  const invoice = (invoiceRows[0] as InvoiceRow | undefined) ?? null
  return {
    query: q,
    match: 'tx_hash',
    verified: paymentSettled(first),
    invoice,
    payments,
    payment: first,
  }
}

export async function totalConfirmed(invoiceId: string): Promise<bigint> {
  const rows = await sql`
    select coalesce(sum(amount_micro), 0)::text as total
    from payments where invoice_id = ${invoiceId} and status in ('confirmed', 'swept')
  `
  return toMicro(rows[0]?.total ?? '0')
}
