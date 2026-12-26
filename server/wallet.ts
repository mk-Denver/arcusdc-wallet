/**
 * Self-hosted USDC wallet on the active chain.
 *
 * The owner sees one balance, one receive address, and can send USDC. Invoice
 * settlement still lands here (treasury / wallet address). Simulate mode keeps
 * an internal ledger so the wallet UI works without signing or RPC writes.
 *
 * Live sends use WALLET_PRIVATE_KEY when set, otherwise OPERATOR_PRIVATE_KEY,
 * and only if that key controls the wallet address. On Arc, gas is USDC from
 * the same balance, with maxFeePerGas floored by the chain registry.
 */

import { getAddress, isAddress, keccak256, toBytes, type Address, type Hex } from 'viem'
import QRCode from 'qrcode'
import { config } from './config'
import { sql } from './db'
import { badRequest, ApiError } from './errors'
import { newId } from './ids'
import { AmountError, formatUsdc, parseUsdc, toMicro } from './money'
import { nativeWeiToPaymentMicro, paymentMicroToNativeWei } from './gas'
import {
  assertSuccessfulReceipt,
  broadcastUsdcTransfer,
  getNativeBalance,
  getPublicClient,
  getUsdcBalance,
  quoteUsdcTransfer,
  scanIncomingTransfers,
  headBlock,
  walletSignerAddress,
} from './rpc'
import { listInvoices, mustGetInvoice } from './invoices'
import { listPaymentsForInvoice } from './payments'
import { serializeInvoice, serializePayment } from './serialize'
import type { SweepRow } from './types'

export interface WalletAccountRow {
  id: string
  address: string
  address_mode: string
  simulated_balance_micro: string | number | bigint
  ledger_ready: boolean
  created_at: string | Date
  updated_at: string | Date
}

export interface WalletTransferRow {
  id: string
  chain_id: number
  direction: 'in' | 'out'
  kind: string
  amount_micro: string | number | bigint
  fee_micro: string | number | bigint
  counterparty: string | null
  tx_hash: string | null
  log_index: number | null
  block_number: string | number | bigint | null
  status: string
  memo: string | null
  invoice_id: string | null
  error: string | null
  created_at: string | Date
  confirmed_at: string | Date | null
}

function demoWalletAddress(): Address {
  return getAddress(`0x${keccak256(toBytes(`arcpay:wallet:demo:${config.network}`)).slice(26)}`)
}

function configuredWalletAddress(): { address: Address; mode: 'treasury' | 'signer' } | null {
  if (config.treasury) return { address: getAddress(config.treasury), mode: 'treasury' }
  const signer = walletSignerAddress()
  if (signer) return { address: getAddress(signer), mode: 'signer' }
  return null
}

export function canSignWallet(address: string): boolean {
  const signer = walletSignerAddress()
  return Boolean(signer && signer.toLowerCase() === address.toLowerCase())
}

async function backfillSimulatedLedger(account: WalletAccountRow): Promise<WalletAccountRow> {
  if (config.mode !== 'simulate' || account.ledger_ready) return account
  const updated = await sql.begin(async (tx) => {
    const db = tx as typeof sql
    const locked = (await db`select * from wallet_accounts where id = 'default' for update`)[0] as WalletAccountRow
    if (locked.ledger_ready) return locked
    const sweeps = await db`
      select id, invoice_id, source_chain_id, amount_micro
      from sweeps
      where status = 'completed'
      order by created_at
    `
    let credited = 0n
    for (const sweep of sweeps) {
      const amount = toMicro(sweep.amount_micro)
      const inserted = await db`
        insert into wallet_transfers (
          id, chain_id, direction, kind, amount_micro, status, invoice_id, memo, confirmed_at
        ) values (
          ${newId('wtx')}, ${Number(sweep.source_chain_id)}, 'in', 'invoice', ${amount.toString()},
          'confirmed', ${sweep.invoice_id}, ${'Invoice settlement'}, now()
        )
        on conflict do nothing
        returning id
      `
      if (inserted[0]) credited += amount
    }
    const rows = await db`
      update wallet_accounts
      set simulated_balance_micro = simulated_balance_micro + ${credited.toString()},
          ledger_ready = true,
          updated_at = now()
      where id = 'default'
      returning *
    `
    return rows[0] as WalletAccountRow
  })
  return updated as WalletAccountRow
}

/** Load or create the single wallet account and keep its address in sync with config. */
export async function ensureWalletAccount(): Promise<WalletAccountRow> {
  const configured = configuredWalletAddress()
  const existing = (await sql`select * from wallet_accounts where id = 'default' limit 1`)[0] as
    | WalletAccountRow
    | undefined

  if (!existing) {
    const address = configured?.address ?? demoWalletAddress()
    const mode = configured?.mode ?? 'demo'
    await sql`
      insert into wallet_accounts (id, address, address_mode)
      values ('default', ${address}, ${mode})
      on conflict (id) do nothing
    `
  } else if (configured && existing.address.toLowerCase() !== configured.address.toLowerCase()) {
    await sql`
      update wallet_accounts
      set address = ${configured.address}, address_mode = ${configured.mode}, updated_at = now()
      where id = 'default'
    `
  }

  const row = (await sql`select * from wallet_accounts where id = 'default' limit 1`)[0] as WalletAccountRow
  return backfillSimulatedLedger(row)
}

export async function walletBalanceMicro(account?: WalletAccountRow): Promise<bigint> {
  const wallet = account ?? (await ensureWalletAccount())
  if (config.mode === 'simulate') return toMicro(wallet.simulated_balance_micro)
  return getUsdcBalance(config.hub, wallet.address as Address)
}

function parseAmount(raw: unknown): bigint {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw badRequest('INVALID_AMOUNT', 'amount must be a USDC decimal string')
  }
  try {
    const amount = parseUsdc(raw)
    if (amount <= 0n) throw badRequest('INVALID_AMOUNT', 'amount must be greater than zero')
    return amount
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof AmountError) throw badRequest('INVALID_AMOUNT', error.message)
    throw error
  }
}

function parseRecipient(raw: unknown): Address {
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) {
    throw badRequest('INVALID_ADDRESS', 'to must be a valid EVM address')
  }
  return getAddress(raw)
}

export function serializeTransfer(row: WalletTransferRow) {
  return {
    id: row.id,
    object: 'wallet_transfer',
    chain_id: row.chain_id,
    direction: row.direction,
    kind: row.kind,
    amount: formatUsdc(toMicro(row.amount_micro)),
    amount_micro: toMicro(row.amount_micro).toString(),
    fee: formatUsdc(toMicro(row.fee_micro)),
    counterparty: row.counterparty,
    tx_hash: row.tx_hash,
    status: row.status,
    memo: row.memo,
    invoice_id: row.invoice_id,
    error: row.error,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
    confirmed_at: row.confirmed_at
      ? row.confirmed_at instanceof Date
        ? row.confirmed_at.toISOString()
        : new Date(row.confirmed_at).toISOString()
      : null,
  }
}

export async function listWalletActivity(limit = 50) {
  const capped = Math.min(Math.max(limit, 1), 200)
  const rows = await sql`
    select * from wallet_transfers
    order by created_at desc
    limit ${capped}
  `
  return (rows as WalletTransferRow[]).map(serializeTransfer)
}

export async function walletOverview() {
  const account = await ensureWalletAccount()
  const balance = await walletBalanceMicro(account)
  const qr = await QRCode.toDataURL(account.address, { margin: 1, width: 240 })
  const signer = walletSignerAddress()
  const canSend = config.mode === 'simulate' || canSignWallet(account.address)
  const activity = await listWalletActivity(20)
  const invoices = (await listInvoices(undefined, 12)).map(serializeInvoice)
  return {
    address: account.address,
    address_mode: account.address_mode,
    qr_png_data_url: qr,
    balance: formatUsdc(balance),
    balance_micro: balance.toString(),
    currency: 'USDC',
    network: config.network,
    mode: config.mode,
    chain_id: config.hub.chainId,
    chain: config.hub.name,
    can_send: canSend,
    send_disabled_reason: canSend
      ? null
      : 'Set WALLET_PRIVATE_KEY (or OPERATOR_PRIVATE_KEY) to the key that controls this wallet address to send.',
    signer_address: signer ?? null,
    simulate: config.mode === 'simulate',
    activity,
    invoices,
  }
}

export async function quoteWalletSend(toRaw: unknown, amountRaw: unknown) {
  const to = parseRecipient(toRaw)
  const amount = parseAmount(amountRaw)
  const account = await ensureWalletAccount()
  if (to.toLowerCase() === account.address.toLowerCase()) {
    throw badRequest('INVALID_ADDRESS', 'Cannot send to the wallet\'s own address')
  }
  if (config.mode === 'simulate') {
    return {
      to,
      amount: formatUsdc(amount),
      amount_micro: amount.toString(),
      fee: '0',
      fee_micro: '0',
      total: formatUsdc(amount),
      simulate: true,
    }
  }
  if (!canSignWallet(account.address)) {
    throw new ApiError(503, 'WALLET_KEY_REQUIRED', 'Wallet signing key does not control this address')
  }
  const quote = await quoteUsdcTransfer(config.hub, account.address as Address, to, amount)
  return {
    to,
    amount: formatUsdc(amount),
    amount_micro: amount.toString(),
    fee: formatUsdc(quote.feeMicro),
    fee_micro: quote.feeMicro.toString(),
    total: formatUsdc(amount + quote.feeMicro),
    max_fee_per_gas: quote.maxFeePerGas.toString(),
    simulate: false,
  }
}

async function debitSimulated(amount: bigint, transferId: string, to: string, memo: string | null): Promise<WalletTransferRow> {
  return sql.begin(async (tx) => {
    const db = tx as typeof sql
    const locked = (await db`select * from wallet_accounts where id = 'default' for update`)[0] as WalletAccountRow
    const balance = toMicro(locked.simulated_balance_micro)
    if (balance < amount) throw badRequest('INSUFFICIENT_FUNDS', 'Wallet balance is too low for this send')
    await db`
      update wallet_accounts
      set simulated_balance_micro = simulated_balance_micro - ${amount.toString()}, updated_at = now()
      where id = 'default'
    `
    const rows = await db`
      insert into wallet_transfers (
        id, chain_id, direction, kind, amount_micro, counterparty, status, memo, tx_hash, confirmed_at
      ) values (
        ${transferId}, ${config.hub.chainId}, 'out', 'send', ${amount.toString()}, ${to},
        'confirmed', ${memo}, ${`sim:send:${transferId}`}, now()
      )
      returning *
    `
    return rows[0] as WalletTransferRow
  }) as Promise<WalletTransferRow>
}

export async function sendWalletUsdc(input: { to: unknown; amount: unknown; memo?: unknown }) {
  const to = parseRecipient(input.to)
  const amount = parseAmount(input.amount)
  const memo = typeof input.memo === 'string' ? input.memo.trim().slice(0, 200) || null : null
  const account = await ensureWalletAccount()
  if (to.toLowerCase() === account.address.toLowerCase()) {
    throw badRequest('INVALID_ADDRESS', 'Cannot send to the wallet\'s own address')
  }

  const transferId = newId('wtx')

  if (config.mode === 'simulate') {
    const row = await debitSimulated(amount, transferId, to, memo)
    return serializeTransfer(row)
  }

  if (!canSignWallet(account.address)) {
    throw new ApiError(503, 'WALLET_KEY_REQUIRED', 'Wallet signing key does not control this address')
  }

  const from = account.address as Address
  const quote = await quoteUsdcTransfer(config.hub, from, to, amount)
  const [tokenBalance, nativeBalance] = await Promise.all([
    getUsdcBalance(config.hub, from),
    getNativeBalance(config.hub, from),
  ])
  if (tokenBalance < amount) throw badRequest('INSUFFICIENT_FUNDS', 'Wallet balance is too low for this send')
  if (config.hub.nativeGas.sharedWithPaymentToken) {
    const needed = paymentMicroToNativeWei(config.hub, amount) + quote.gasLimit * quote.maxFeePerGas
    if (nativeBalance < needed) {
      throw badRequest(
        'INSUFFICIENT_FUNDS',
        `Need ${formatUsdc(amount + quote.feeMicro)} USDC to cover the send and Arc gas`,
      )
    }
  } else if (nativeBalance < quote.gasLimit * quote.maxFeePerGas) {
    throw badRequest('INSUFFICIENT_GAS', 'Wallet cannot pay the network fee for this send')
  }

  await sql`
    insert into wallet_transfers (
      id, chain_id, direction, kind, amount_micro, fee_micro, counterparty, status, memo
    ) values (
      ${transferId}, ${config.hub.chainId}, 'out', 'send', ${amount.toString()}, ${quote.feeMicro.toString()},
      ${to}, 'pending', ${memo}
    )
  `

  let hash: Hex
  try {
    hash = await broadcastUsdcTransfer(config.hub, to, amount, quote)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await sql`update wallet_transfers set status = 'failed', error = ${message} where id = ${transferId}`
    throw new ApiError(502, 'SEND_FAILED', message)
  }

  await sql`update wallet_transfers set tx_hash = ${hash}, status = 'submitted' where id = ${transferId}`

  try {
    const receipt = await getPublicClient(config.hub).waitForTransactionReceipt({ hash })
    assertSuccessfulReceipt(receipt, 'wallet send', hash)
    const feeMicro = config.hub.nativeGas.sharedWithPaymentToken
      ? nativeWeiToPaymentMicro(config.hub, receipt.gasUsed * (receipt.effectiveGasPrice ?? quote.maxFeePerGas))
      : quote.feeMicro
    const rows = await sql`
      update wallet_transfers
      set status = 'confirmed',
          block_number = ${receipt.blockNumber.toString()},
          fee_micro = ${feeMicro.toString()},
          confirmed_at = now()
      where id = ${transferId}
      returning *
    `
    return serializeTransfer(rows[0] as WalletTransferRow)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await sql`update wallet_transfers set status = 'submitted', error = ${message} where id = ${transferId}`
    throw new ApiError(502, 'SEND_UNCONFIRMED', `Broadcast ${hash} but confirmation failed: ${message}`)
  }
}

export async function simulateWalletReceive(amountRaw: unknown, memoRaw?: unknown) {
  if (config.mode !== 'simulate' && !config.allowDemoPay) {
    throw badRequest('SIMULATE_DISABLED', 'Simulated receives are only available in simulate mode')
  }
  const amount = parseAmount(amountRaw)
  const memo = typeof memoRaw === 'string' ? memoRaw.trim().slice(0, 200) || 'Simulated receive' : 'Simulated receive'
  await ensureWalletAccount()
  const transferId = newId('wtx')
  const row = await sql.begin(async (tx) => {
    const db = tx as typeof sql
    await db`select id from wallet_accounts where id = 'default' for update`
    await db`
      update wallet_accounts
      set simulated_balance_micro = simulated_balance_micro + ${amount.toString()}, updated_at = now()
      where id = 'default'
    `
    const inserted = await db`
      insert into wallet_transfers (
        id, chain_id, direction, kind, amount_micro, status, memo, tx_hash, confirmed_at
      ) values (
        ${transferId}, ${config.hub.chainId}, 'in', 'receive', ${amount.toString()},
        'confirmed', ${memo}, ${`sim:receive:${transferId}`}, now()
      )
      returning *
    `
    return inserted[0] as WalletTransferRow
  })
  return serializeTransfer(row as WalletTransferRow)
}

/** Credit the wallet ledger when an invoice sweep completes. Idempotent per invoice. */
export async function creditWalletFromSweep(sweep: SweepRow, simulated: boolean): Promise<void> {
  await ensureWalletAccount()
  const amount = toMicro(sweep.amount_micro)
  await sql.begin(async (tx) => {
    const db = tx as typeof sql
    await db`select id from wallet_accounts where id = 'default' for update`
    const inserted = await db`
      insert into wallet_transfers (
        id, chain_id, direction, kind, amount_micro, status, invoice_id, memo, confirmed_at
      ) values (
        ${newId('wtx')}, ${sweep.source_chain_id}, 'in', 'invoice', ${amount.toString()},
        'confirmed', ${sweep.invoice_id}, ${'Invoice settlement'}, now()
      )
      on conflict do nothing
      returning id
    `
    if (inserted[0] && simulated && config.mode === 'simulate') {
      await db`
        update wallet_accounts
        set simulated_balance_micro = simulated_balance_micro + ${amount.toString()},
            ledger_ready = true,
            updated_at = now()
        where id = 'default'
      `
    }
  })
}

export async function recordWalletReceive(input: {
  chainId: number
  amountMicro: bigint
  txHash: string
  logIndex: number
  blockNumber: bigint
  fromAddress: string
}): Promise<void> {
  await sql`
    insert into wallet_transfers (
      id, chain_id, direction, kind, amount_micro, counterparty, tx_hash, log_index,
      block_number, status, memo, confirmed_at
    ) values (
      ${newId('wtx')}, ${input.chainId}, 'in', 'receive', ${input.amountMicro.toString()},
      ${input.fromAddress}, ${input.txHash}, ${input.logIndex}, ${input.blockNumber.toString()},
      'confirmed', ${'Direct receive'}, now()
    )
    on conflict do nothing
  `
}

export async function getWalletCursor(chainId: number, initial: bigint): Promise<bigint> {
  const rows = await sql`select last_block from wallet_cursors where chain_id = ${chainId} limit 1`
  if (rows[0]) return BigInt(String(rows[0].last_block))
  await sql`
    insert into wallet_cursors (chain_id, last_block) values (${chainId}, ${initial.toString()})
    on conflict (chain_id) do nothing
  `
  return initial
}

export async function setWalletCursor(chainId: number, block: bigint): Promise<void> {
  await sql`
    insert into wallet_cursors (chain_id, last_block, updated_at)
    values (${chainId}, ${block.toString()}, now())
    on conflict (chain_id) do update set last_block = ${block.toString()}, updated_at = now()
  `
}

export async function adminInvoiceDetail(id: string) {
  const invoice = await mustGetInvoice(id)
  const payments = await listPaymentsForInvoice(invoice.id)
  return { invoice: serializeInvoice(invoice), payments: payments.map(serializePayment) }
}

/**
 * Record finalized USDC arriving at the wallet address.
 * Invoice payouts from the hub are skipped; those are credited when the sweep completes.
 */
export async function pollWalletDeposits(): Promise<void> {
  if (config.mode !== 'live') return
  const account = await ensureWalletAccount()
  const address = account.address as Address

  for (const chain of config.chains) {
    try {
      const head = await headBlock(chain)
      const finalized = head - BigInt(config.confirmations)
      const cursor = await getWalletCursor(chain.chainId, finalized)
      if (finalized <= cursor) continue

      const transfers = await scanIncomingTransfers(chain, [address], cursor + 1n, finalized)
      const hub = config.hubAddresses.get(chain.chainId)?.toLowerCase()
      for (const transfer of transfers) {
        if (hub && transfer.from.toLowerCase() === hub) continue
        if (transfer.to.toLowerCase() !== address.toLowerCase()) continue
        await recordWalletReceive({
          chainId: chain.chainId,
          amountMicro: transfer.value,
          txHash: transfer.txHash,
          logIndex: transfer.logIndex,
          blockNumber: transfer.blockNumber,
          fromAddress: transfer.from,
        })
      }
      await setWalletCursor(chain.chainId, finalized)
    } catch (error) {
      console.warn(
        `[wallet] ${chain.name} deposit scan failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}
