import { config } from './config'
import { sql } from './db'
import { badRequest, conflict, notFound } from './errors'
import { invoiceSalt, predictDepositAddress } from './addresses'
import { newId, newToken } from './ids'
import { AmountError, parseUsdc, toMicro } from './money'
import { hashToken } from './keys'
import { emitEvent } from './webhooks'
import { asJson, stableStringify } from './json'
import type { InvoiceRow, InvoiceStatus } from './types'

const MAX_METADATA_BYTES = 8 * 1024
const MIN_TTL = 60
const MAX_TTL = 7 * 24 * 60 * 60

export interface CreateInvoiceInput {
  amount: string
  externalId?: string
  description?: string
  metadata?: Record<string, unknown>
  successUrl?: string
  cancelUrl?: string
  mobileDeepLink?: string
  expiresInSeconds?: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function validUrl(value: string | undefined, field: string): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol')
    return url.toString()
  } catch {
    throw badRequest('INVALID_URL', `${field} must be an absolute http(s) URL`)
  }
}

function validDeepLink(value: string | undefined): string | null {
  if (!value) return null
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+$/.test(value) || value.length > 2048) {
    throw badRequest('INVALID_DEEP_LINK', 'mobile_deep_link must be a deep link like myapp://checkout')
  }
  return value
}

export async function mustGetInvoice(id: string): Promise<InvoiceRow> {
  const rows = await sql`select * from invoices where id = ${id} limit 1`
  const row = rows[0]
  if (!row) throw notFound(`Invoice ${id} not found`)
  return row as InvoiceRow
}

async function createSession(invoiceId: string, expiresAt: Date): Promise<string> {
  const token = newToken('cs_')
  await sql`
    insert into checkout_sessions (id, invoice_id, token_hash, expires_at)
    values (${newId('cs')}, ${invoiceId}, ${hashToken(token)}, ${expiresAt})
  `
  return token
}

export interface CreateInvoiceResult {
  invoice: InvoiceRow
  token: string
  created: boolean
}

export async function createInvoice(input: CreateInvoiceInput): Promise<CreateInvoiceResult> {
  let amountMicro: bigint
  try {
    amountMicro = parseUsdc(input.amount)
  } catch (error) {
    if (error instanceof AmountError) throw badRequest('INVALID_AMOUNT', error.message)
    throw error
  }
  if (amountMicro < BigInt(config.minAmountMicro)) {
    throw badRequest('AMOUNT_TOO_SMALL', `Minimum amount is ${config.minAmountMicro / 1_000_000} USDC`)
  }
  if (amountMicro > BigInt(config.maxAmountMicro)) {
    throw badRequest('AMOUNT_TOO_LARGE', 'Amount exceeds the configured maximum')
  }
  if (input.description && input.description.length > 500) {
    throw badRequest('DESCRIPTION_TOO_LONG', 'description must be 500 characters or fewer')
  }
  const metadata = input.metadata ?? {}
  if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_METADATA_BYTES) {
    throw badRequest('METADATA_TOO_LARGE', 'metadata must serialize to 8KB or less')
  }

  const successUrl = validUrl(input.successUrl, 'success_url')
  const cancelUrl = validUrl(input.cancelUrl, 'cancel_url')
  const mobileDeepLink = validDeepLink(input.mobileDeepLink)

  if (input.externalId) {
    if (input.externalId.length > 200) throw badRequest('EXTERNAL_ID_TOO_LONG', 'external_id must be 200 characters or fewer')
    const existing = await sql`select * from invoices where external_id = ${input.externalId} limit 1`
    if (existing[0]) {
      const row = existing[0] as InvoiceRow
      const differs =
        toMicro(row.amount_micro) !== amountMicro ||
        (row.description ?? null) !== (input.description ?? null) ||
        stableStringify(asJson(row.metadata, {})) !== stableStringify(metadata) ||
        (row.success_url ?? null) !== successUrl ||
        (row.cancel_url ?? null) !== cancelUrl ||
        (row.mobile_deep_link ?? null) !== mobileDeepLink
      if (differs) {
        throw conflict('EXTERNAL_ID_CONFLICT', 'An invoice with this external_id already exists with different parameters')
      }
      const token = await createSession(row.id, new Date(row.expires_at))
      return { invoice: row, token, created: false }
    }
  }

  const id = newId('inv')
  const salt = invoiceSalt(id)
  const { address, mode } = predictDepositAddress(salt)
  const ttl = clamp(input.expiresInSeconds ?? config.invoiceTtlSeconds, MIN_TTL, MAX_TTL)
  const expiresAt = new Date(Date.now() + ttl * 1_000)

  const rows = await sql`
    insert into invoices (
      id, external_id, amount_micro, currency, status, description, metadata,
      success_url, cancel_url, mobile_deep_link, deposit_address, salt, address_mode, expires_at
    ) values (
      ${id}, ${input.externalId ?? null}, ${amountMicro.toString()}, 'USDC', 'open',
      ${input.description ?? null}, ${JSON.stringify(metadata)}::jsonb,
      ${successUrl}, ${cancelUrl},
      ${mobileDeepLink}, ${address}, ${salt}, ${mode}, ${expiresAt}
    )
    returning *
  `
  const invoice = rows[0] as InvoiceRow

  await emitEvent('invoice.created', id, {
    invoice_id: id,
    amount: invoice.amount_micro.toString(),
    deposit_address: address,
    chains: config.chains.map((chain) => ({ key: chain.key, chain_id: chain.chainId, name: chain.name })),
  })

  const token = await createSession(id, expiresAt)
  return { invoice, token, created: true }
}

export async function listInvoices(status?: string, limit = 50): Promise<InvoiceRow[]> {
  const capped = Math.min(Math.max(limit, 1), 200)
  const rows = status
    ? await sql`select * from invoices where status = ${status} order by created_at desc limit ${capped}`
    : await sql`select * from invoices order by created_at desc limit ${capped}`
  return rows as InvoiceRow[]
}

export async function cancelInvoice(id: string): Promise<InvoiceRow> {
  const invoice = await mustGetInvoice(id)
  if (invoice.status !== 'open') {
    throw badRequest('INVOICE_NOT_CANCELLABLE', `Invoice is ${invoice.status} and cannot be cancelled`)
  }
  const rows = await sql`
    update invoices
    set status = 'cancelled', cancelled_at = now(), updated_at = now()
    where id = ${id} and status = 'open'
    returning *
  `
  const updated = rows[0] as InvoiceRow | undefined
  if (!updated) {
    throw conflict('INVOICE_STATE_CHANGED', 'Invoice is no longer open; cancel raced with another update')
  }
  await emitEvent('invoice.cancelled', id, { invoice_id: id })
  return updated
}

type SqlClient = typeof sql

/** Recompute amount_paid + status from confirmed payments, emitting transitions. */
export async function recomputeInvoice(invoiceId: string, db: SqlClient = sql): Promise<InvoiceRow> {
  const invoiceRows = await db`select * from invoices where id = ${invoiceId} limit 1`
  const invoice = invoiceRows[0] as InvoiceRow | undefined
  if (!invoice) throw notFound(`Invoice ${invoiceId} not found`)
  const sums = await db`
    select coalesce(sum(amount_micro), 0)::text as total
    from payments
    where invoice_id = ${invoiceId} and status in ('confirmed', 'swept')
  `
  const paid = toMicro(sums[0]?.total ?? '0')
  const amount = toMicro(invoice.amount_micro)
  const now = new Date()
  let status: InvoiceStatus = invoice.status
  let paidAt: Date | null = invoice.paid_at ? new Date(invoice.paid_at) : null

  if (invoice.status !== 'cancelled') {
    if (paid >= amount && amount > 0n) {
      status = paid > amount ? 'overpaid' : 'paid'
      paidAt = paidAt ?? now
    } else if (new Date(invoice.expires_at) <= now) {
      status = paid > 0n ? 'underpaid' : 'expired'
    } else {
      status = 'open'
    }
  }

  const rows = await db`
    update invoices
    set amount_paid_micro = ${paid.toString()}, status = ${status}, paid_at = ${paidAt}, updated_at = now()
    where id = ${invoiceId} and status <> 'cancelled'
    returning *
  `
  const updated = (rows[0] as InvoiceRow | undefined) ?? ((await db`select * from invoices where id = ${invoiceId} limit 1`)[0] as InvoiceRow)

  if (status !== invoice.status) {
    const map: Partial<Record<InvoiceStatus, string>> = {
      paid: 'invoice.paid',
      overpaid: 'invoice.overpaid',
      underpaid: 'invoice.underpaid',
      expired: 'invoice.expired',
    }
    const eventType = map[status]
    if (eventType) {
      await emitEvent(eventType, invoiceId, {
        invoice_id: invoiceId,
        status,
        amount: invoice.amount_micro.toString(),
        amount_paid: paid.toString(),
      }, db)
    }
  }
  return updated
}

/** Expire / mark-underpaid every past-due open invoice. */
export async function expireDueInvoices(): Promise<number> {
  const rows = await sql`select id from invoices where status = 'open' and expires_at <= now()`
  for (const row of rows) {
    await recomputeInvoice(row.id)
  }
  return rows.length
}
