export type InvoiceStatus = 'open' | 'paid' | 'overpaid' | 'underpaid' | 'expired' | 'cancelled'
/** Payment/sweep rows keep chain_id so another EVM chain can be added without a schema rewrite. */
export type PaymentStatus = 'detected' | 'confirmed' | 'sweeping' | 'swept' | 'sweep_failed' | 'unmatched'
export type SweepStatus = 'pending' | 'processing' | 'submitted' | 'completed' | 'failed' | 'legacy_hold'
export type ApiKeyKind = 'secret' | 'publishable'

export interface InvoiceRow {
  id: string
  external_id: string | null
  amount_micro: string | number | bigint
  currency: string
  status: InvoiceStatus
  description: string | null
  metadata: Record<string, unknown>
  success_url: string | null
  cancel_url: string | null
  mobile_deep_link: string | null
  deposit_address: string
  salt: string
  address_mode: string
  amount_paid_micro: string | number | bigint
  source_chain_id: number | null
  payer_address: string | null
  payment_tx_hash: string | null
  expires_at: string | Date
  paid_at: string | Date | null
  cancelled_at: string | Date | null
  created_at: string | Date
  updated_at: string | Date
}

export interface PaymentRow {
  id: string
  invoice_id: string
  chain_id: number
  asset: string
  amount_micro: string | number | bigint
  tx_hash: string | null
  log_index: number | null
  block_number: string | number | bigint | null
  from_address: string | null
  status: PaymentStatus
  confirmations: number
  detected_at: string | Date
  confirmed_at: string | Date | null
  swept_block_number: string | number | bigint | null
}

export interface SweepRow {
  id: string
  invoice_id: string
  source_chain_id: number
  amount_micro: string | number | bigint
  status: SweepStatus
  tx_hashes: string[]
  error: string | null
  block_number: string | number | bigint | null
  created_at: string | Date
  updated_at: string | Date
}

export interface TakeResponse {
  status: number
  body: unknown
  replayed: boolean
}
