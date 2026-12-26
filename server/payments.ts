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
    where chain_id = ${input.chainId}
      and lower(tx_hash) = ${input.txHash.toLowerCase()}
      and log_index = ${logIndex}
    limit 1
  `
  return (byLog[0] as PaymentRow | undefined) ?? null
}

async function invoiceStatus(db: SqlClient, invoiceId: string): Promise<string | null> {
  const rows = await db`select status from invoices where id = ${invoiceId} limit 1`
  return (rows[0]?.status as string | undefined) ?? null
}

async function insertDetectedPayment(input: RecordPaymentInput, db: SqlClient): Promise<PaymentRow | null> {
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
  return (rows[0] as PaymentRow | undefined) ?? null
}

/** Insert a detected payment (deduped by chain + tx + log, and by tx + invoice). */
export async function recordPayment(input: RecordPaymentInput, db: SqlClient = sql): Promise<PaymentRow | null> {
  const existing = await findExistingPayment(db, input)
  if (existing) return existing.status === 'detected' || existing.status === 'unmatched' ? existing : null

  const row = await insertDetectedPayment(input, db)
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

export async function recordUnmatchedPayment(input: RecordPaymentInput, db: SqlClient = sql): Promise<PaymentRow | null> {
  const rows = await db`
    insert into payments (id, invoice_id, chain_id, asset, amount_micro, tx_hash, log_index, block_number, from_address, status)
    values (
      ${newId('pay')}, ${input.invoiceId}, ${input.chainId}, 'USDC', ${input.amountMicro.toString()},
      ${input.txHash}, ${input.logIndex ?? 0}, ${input.blockNumber === undefined || input.blockNumber === null ? null : input.blockNumber.toString()},
      ${input.fromAddress ?? null}, 'unmatched'
    )
    on conflict (chain_id, tx_hash, log_index) do nothing
    returning *
  `
  const inserted = rows[0] as PaymentRow | undefined
  if (!inserted) return findExistingPayment(db, input)

  await emitEvent('payment.unmatched', inserted.id, {
    invoice_id: input.invoiceId,
    ...chainLabel(input.chainId),
    amount: input.amountMicro.toString(),
    tx_hash: input.txHash,
    reason: 'cancelled_invoice',
  }, db)
  return inserted
}

async function confirmPaymentInTx(db: SqlClient, paymentId: string): Promise<ConfirmPaymentResult | null> {
  const current = await db`select * from payments where id = ${paymentId} limit 1`
  const pending = current[0] as PaymentRow | undefined
  if (!pending) return null
  if ((await invoiceStatus(db, pending.invoice_id)) === 'cancelled') {
    const updated = await db`
      update payments set status = 'unmatched'
      where id = ${paymentId} and status = 'detected'
      returning *
    `
    const row = updated[0] as PaymentRow | undefined
    if (row) {
      await emitEvent('payment.unmatched', row.id, {
        invoice_id: row.invoice_id,
        ...chainLabel(row.chain_id),
        amount: row.amount_micro.toString(),
        tx_hash: row.tx_hash,
        reason: 'cancelled_invoice',
      }, db)
    }
    return null
  }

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
  if ((await invoiceStatus(sql, input.invoiceId)) === 'cancelled') {
    await recordUnmatchedPayment(input)
    return null
  }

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

export async function unsweptPaymentTotal(invoiceId: string, db: SqlClient = sql): Promise<bigint> {
  const rows = await db`
    select coalesce(sum(amount_micro), 0)::text as total
    from payments
    where invoice_id = ${invoiceId} and status in ('detected', 'confirmed', 'sweep_failed')
  `
  return toMicro(rows[0]?.total ?? '0')
}

/**
 * Funds that were still at the deposit address at `finalizedBlock`.
 * A payment swept after that height was still present. A swept row with an
 * unknown block counts as present only for a recent live sweep; old,
 * pre-upgrade, and simulated sweeps are treated as already gone.
 */
export async function accountedBalanceAt(
  invoiceId: string,
  finalizedBlock: bigint,
  db: SqlClient = sql,
): Promise<bigint> {
  const grace = config.paymentGraceSeconds
  const rows = await db`
    select coalesce(sum(p.amount_micro), 0)::text as total
    from payments p
    left join sweeps s on s.id = 'swp_' || p.id
    where p.invoice_id = ${invoiceId}
      and (
        p.status in ('detected', 'confirmed', 'sweep_failed', 'unmatched')
        or (
          p.status = 'swept'
          and (
            p.swept_block_number > ${finalizedBlock.toString()}
            or (
              p.swept_block_number is null
              and coalesce(p.tx_hash, '') not like 'sim_%'
              and s.id is not null
              and coalesce(s.tx_hashes::text, '') not like '%sim:sweep:%'
              and s.updated_at > now() - (${grace} * interval '1 second')
            )
          )
        )
      )
  `
  return toMicro(rows[0]?.total ?? '0')
}

export async function hasInFlightSweep(invoiceId: string, db: SqlClient = sql): Promise<boolean> {
  const rows = await db`
    select id from sweeps
    where invoice_id = ${invoiceId} and status in ('pending', 'processing', 'submitted')
    limit 1
  `
  return rows.length > 0
}

export async function unmatchedPaymentTotal(invoiceId: string, db: SqlClient = sql): Promise<bigint> {
  const rows = await db`
    select coalesce(sum(amount_micro), 0)::text as total
    from payments
    where invoice_id = ${invoiceId} and status = 'unmatched'
  `
  return toMicro(rows[0]?.total ?? '0')
}

export type FinalizedBalanceReader = () => Promise<bigint | null>

/**
 * Credit a missed deposit discovered via finalized balanceOf.
 * The historical balance is read before the invoice lock; the lock then
 * reconciles DB state, including swept payments whose sweep landed after
 * `finalizedBlock`.
 */
export async function creditBalanceFallback(input: {
  invoiceId: string
  chainId: number
  blockNumber: bigint
  observationId: string
  readFinalizedBalance: FinalizedBalanceReader
}): Promise<ConfirmPaymentResult | null> {
  const balance = await input.readFinalizedBalance()
  if (balance === null) return null

  return sql.begin(async (tx) => {
    const db = tx as SqlClient
    await db`select id from invoices where id = ${input.invoiceId} for update`
    if (await hasInFlightSweep(input.invoiceId, db)) return null
    const accounted = await accountedBalanceAt(input.invoiceId, input.blockNumber, db)
    if (balance <= accounted) return null
    const missing = balance - accounted
    const paymentInput: RecordPaymentInput = {
      invoiceId: input.invoiceId,
      chainId: input.chainId,
      amountMicro: missing,
      txHash: `recon_${input.invoiceId}_${input.blockNumber.toString()}_${input.observationId}`,
      logIndex: 0,
      blockNumber: input.blockNumber,
      fromAddress: null,
    }
    const inserted = await insertDetectedPayment(paymentInput, db)
    if (!inserted) return null
    const result = await confirmPaymentInTx(db, inserted.id)
    return result ? { created: true, result, payment: inserted } : null
  }).then(async (outcome) => {
    if (!outcome) return null
    if (outcome.created) {
      await emitEvent('payment.detected', outcome.payment.id, {
        invoice_id: input.invoiceId,
        ...chainLabel(input.chainId),
        amount: outcome.payment.amount_micro.toString(),
        tx_hash: outcome.payment.tx_hash,
      })
    }
    await emitEvent('payment.confirmed', outcome.result.payment.id, {
      invoice_id: outcome.result.payment.invoice_id,
      ...chainLabel(outcome.result.payment.chain_id),
      amount: outcome.result.payment.amount_micro.toString(),
      tx_hash: outcome.result.payment.tx_hash,
      invoice_status: outcome.result.invoice.status,
    })
    return outcome.result
  })
}

/** Record only the unrecorded finalized balance on a cancelled invoice. */
export async function creditCancelledFallback(input: {
  invoiceId: string
  chainId: number
  blockNumber: bigint
  observationId: string
  readFinalizedBalance: FinalizedBalanceReader
}): Promise<PaymentRow | null> {
  const balance = await input.readFinalizedBalance()
  if (balance === null || balance <= 0n) return null

  return sql.begin(async (tx) => {
    const db = tx as SqlClient
    await db`select id from invoices where id = ${input.invoiceId} for update`
    const accounted = await accountedBalanceAt(input.invoiceId, input.blockNumber, db)
    const delta = balance - accounted
    if (delta <= 0n) return null
    return recordUnmatchedPayment({
      invoiceId: input.invoiceId,
      chainId: input.chainId,
      amountMicro: delta,
      txHash: `recon_${input.invoiceId}_${input.blockNumber.toString()}_${input.observationId}`,
      logIndex: 0,
      blockNumber: input.blockNumber,
      fromAddress: null,
    }, db)
  })
}

export interface PaymentVerification {
  query: string
  match: 'invoice' | 'tx_hash' | null
  verified: boolean
  payment_confirmed: boolean
  invoice_paid: boolean
  invoice: InvoiceRow | null
  payments: PaymentRow[]
  payment: PaymentRow | null
}

function paymentSettled(payment: PaymentRow | null): boolean {
  return payment?.status === 'confirmed' || payment?.status === 'swept'
}

function invoicePaid(invoice: InvoiceRow | null): boolean {
  return invoice?.status === 'paid' || invoice?.status === 'overpaid'
}

/**
 * Look up an invoice by id or a payment by tx hash.
 * `verified` means the invoice is paid/overpaid and, for tx-hash lookups, that
 * the matched payment itself is confirmed or swept.
 */
export async function verifyPaymentQuery(query: string): Promise<PaymentVerification> {
  const q = query.trim()
  const empty = {
    query: q,
    match: null,
    verified: false,
    payment_confirmed: false,
    invoice_paid: false,
    invoice: null,
    payments: [],
    payment: null,
  }
  if (!q) return empty

  if (q.startsWith('inv_')) {
    const rows = await sql`select * from invoices where id = ${q} limit 1`
    const invoice = (rows[0] as InvoiceRow | undefined) ?? null
    const payments = invoice ? await listPaymentsForInvoice(invoice.id) : []
    const paid = invoicePaid(invoice)
    return {
      query: q,
      match: invoice ? 'invoice' : null,
      verified: paid,
      payment_confirmed: payments.some((payment) => paymentSettled(payment)),
      invoice_paid: paid,
      invoice,
      payments,
      payment: payments[0] ?? null,
    }
  }

  const payments = await findPaymentsByTxHash(q)
  const first = payments[0] ?? null
  if (!first) return empty
  const invoiceRows = await sql`select * from invoices where id = ${first.invoice_id} limit 1`
  const invoice = (invoiceRows[0] as InvoiceRow | undefined) ?? null
  const confirmed = paymentSettled(first)
  const paid = invoicePaid(invoice)
  return {
    query: q,
    match: 'tx_hash',
    verified: confirmed && paid,
    payment_confirmed: confirmed,
    invoice_paid: paid,
    invoice,
    payments,
    payment: first,
  }
}

function isSimulatedPayment(row: PaymentRow): boolean {
  return typeof row.tx_hash === 'string' && row.tx_hash.startsWith('sim_')
}

/** Confirm detected payments whose block is at or below the finalized head. */
export async function recoverDetectedPayments(finalizedByChain: Record<number, bigint>): Promise<number> {
  const rows = await sql`select * from payments where status = 'detected'`
  let recovered = 0
  for (const row of rows as PaymentRow[]) {
    const finalized = finalizedByChain[row.chain_id]
    if (finalized === undefined) continue
    if (row.block_number === null || row.block_number === undefined) {
      if (!isSimulatedPayment(row)) continue
    } else if (BigInt(String(row.block_number)) > finalized) {
      continue
    }
    const before = row.status
    const result = await confirmPayment(row.id)
    if (result) recovered += 1
    else if (before === 'detected') {
      const after = await sql`select status from payments where id = ${row.id} limit 1`
      if (after[0]?.status === 'unmatched') recovered += 1
    }
  }
  return recovered
}

export async function totalConfirmed(invoiceId: string): Promise<bigint> {
  const rows = await sql`
    select coalesce(sum(amount_micro), 0)::text as total
    from payments where invoice_id = ${invoiceId} and status in ('confirmed', 'swept')
  `
  return toMicro(rows[0]?.total ?? '0')
}
