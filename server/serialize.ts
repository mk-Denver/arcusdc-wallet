import { formatUsdc, toMicro } from './money'
import { config } from './config'
import { getChainById } from './chains'
import { asJson } from './json'
import type { InvoiceRow, PaymentRow, SweepRow } from './types'

function iso(value: string | Date | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export function serializeInvoice(row: InvoiceRow) {
  const amount = toMicro(row.amount_micro)
  const paid = toMicro(row.amount_paid_micro)
  return {
    id: row.id,
    object: 'invoice',
    external_id: row.external_id,
    status: row.status,
    currency: row.currency,
    amount: formatUsdc(amount),
    amount_micro: amount.toString(),
    amount_paid: formatUsdc(paid),
    deposit_address: row.deposit_address,
    address_mode: row.address_mode,
    description: row.description,
    metadata: asJson<Record<string, unknown>>(row.metadata, {}),
    success_url: row.success_url,
    cancel_url: row.cancel_url,
    mobile_deep_link: row.mobile_deep_link,
    source_chain_id: row.source_chain_id,
    payer_address: row.payer_address,
    payment_tx_hash: row.payment_tx_hash,
    expires_at: iso(row.expires_at),
    paid_at: iso(row.paid_at),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  }
}

export function serializePayment(row: PaymentRow) {
  return {
    id: row.id,
    object: 'payment',
    invoice_id: row.invoice_id,
    chain_id: row.chain_id,
    chain: getChainById(row.chain_id)?.name ?? String(row.chain_id),
    asset: row.asset,
    amount: formatUsdc(toMicro(row.amount_micro)),
    tx_hash: row.tx_hash,
    log_index: row.log_index,
    block_number: row.block_number === null ? null : String(row.block_number),
    from_address: row.from_address,
    status: row.status,
    confirmations: row.confirmations,
    detected_at: iso(row.detected_at),
    confirmed_at: iso(row.confirmed_at),
  }
}

export function serializeSweep(row: SweepRow) {
  return {
    id: row.id,
    object: 'sweep',
    invoice_id: row.invoice_id,
    source_chain_id: row.source_chain_id,
    chain: getChainById(row.source_chain_id)?.name ?? String(row.source_chain_id),
    amount: formatUsdc(toMicro(row.amount_micro)),
    status: row.status,
    tx_hashes: asJson<string[]>(row.tx_hashes, []),
    error: row.error,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  }
}

export interface ClientConfigView {
  network: string
  mode: string
  hub: { chainId: number; name: string }
  addressMode: string
  treasury: string | null
  chains: Array<{ chainId: number; name: string; cctpDomain: number; explorer: string }>
}

export function clientConfig(): ClientConfigView {
  return {
    network: config.network,
    mode: config.mode,
    hub: { chainId: config.hub.chainId, name: config.hub.name },
    addressMode: config.addressMode,
    treasury: config.treasury ?? null,
    chains: config.chains.map((c) => ({
      chainId: c.chainId,
      name: c.name,
      cctpDomain: c.cctpDomain,
      explorer: c.explorer,
    })),
  }
}
