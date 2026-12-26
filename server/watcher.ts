/**
 * Deposit watcher: scans USDC Transfer logs to watched invoices' deposit addresses
 * on every configured chain, records + confirms matured payments, then settles sweeps.
 *
 * Scanning only up to `head - CONFIRMATIONS` is what enforces finality. On first run
 * for a chain the cursor starts at the current head (historical deposits are not
 * replayed). Simulate mode does not scan chains; POST /v1/dev/pay drives payments.
 *
 * On Arc, ERC-20 transfers emit a 6-decimal log from the USDC contract and native
 * sends emit an 18-decimal log from the system emitter. The scanner pairs those
 * 1-to-1 by tx hash, recipient, and amount. A locked balanceOf fallback catches
 * deposits whose logs were missed, without crediting while a sweep is in flight.
 */

import type { Address } from 'viem'
import { config } from './config'
import { sql } from './db'
import { expireDueInvoices } from './invoices'
import { creditBalanceFallback, creditCancelledFallback, ingestPayment, recoverDetectedPayments, recordUnmatchedPayment } from './payments'
import { processPendingSweeps } from './dispatcher'
import { pollWalletDeposits } from './wallet'
import { getUsdcBalanceAt, headBlock, scanIncomingTransfers } from './rpc'
import { deliverDue } from './webhooks'
import { newId } from './ids'
import type { InvoiceRow } from './types'

let busy = false

async function getCursor(chainId: number, initial: bigint): Promise<bigint> {
  const rows = await sql`select last_block from chain_cursors where chain_id = ${chainId} limit 1`
  const row = rows[0]
  if (row) return BigInt(String(row.last_block))
  await sql`insert into chain_cursors (chain_id, last_block) values (${chainId}, ${initial.toString()}) on conflict (chain_id) do nothing`
  return initial
}

async function setCursor(chainId: number, block: bigint): Promise<void> {
  await sql`
    insert into chain_cursors (chain_id, last_block, updated_at) values (${chainId}, ${block.toString()}, now())
    on conflict (chain_id) do update set last_block = ${block.toString()}, updated_at = now()
  `
}

/** Invoices the watcher should still match, including a grace window after expiry/cancel. */
export async function loadWatchInvoices(): Promise<InvoiceRow[]> {
  const grace = config.paymentGraceSeconds
  const rows = await sql`
    select * from invoices
    where status = 'open'
       or (
         status in ('expired', 'underpaid')
         and expires_at > now() - (${grace} * interval '1 second')
       )
       or (
         status = 'cancelled'
         and coalesce(cancelled_at, expires_at) > now() - (${grace} * interval '1 second')
       )
  `
  return rows as InvoiceRow[]
}

export async function reconcileInvoiceBalance(
  chain: (typeof config.chains)[number],
  invoice: InvoiceRow,
  blockNumber: bigint,
  readBalance: (address: Address, atBlock: bigint) => Promise<bigint | null> = (address, atBlock) =>
    getUsdcBalanceAt(chain, address, atBlock),
): Promise<void> {
  const readFinalizedBalance = () => readBalance(invoice.deposit_address as Address, blockNumber)
  if (invoice.status === 'cancelled') {
    await creditCancelledFallback({
      invoiceId: invoice.id,
      chainId: chain.chainId,
      blockNumber,
      observationId: newId('obs'),
      readFinalizedBalance,
    })
    return
  }

  await creditBalanceFallback({
    invoiceId: invoice.id,
    chainId: chain.chainId,
    blockNumber,
    observationId: newId('obs'),
    readFinalizedBalance,
  })
}

async function reconcileBalances(chain: (typeof config.chains)[number], invoices: InvoiceRow[], blockNumber: bigint): Promise<void> {
  for (const invoice of invoices) {
    try {
      await reconcileInvoiceBalance(chain, invoice, blockNumber)
    } catch (error) {
      console.warn(
        `[watcher] ${chain.name} balance reconciliation failed for ${invoice.id}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}

async function finalizedHeads(): Promise<Record<number, bigint>> {
  const heads: Record<number, bigint> = {}
  if (config.mode !== 'live') {
    for (const chain of config.chains) heads[chain.chainId] = 2n ** 63n - 1n
    return heads
  }
  for (const chain of config.chains) {
    try {
      const head = await headBlock(chain)
      heads[chain.chainId] = head - BigInt(config.confirmations)
    } catch (error) {
      console.warn(`[watcher] ${chain.name} head read failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return heads
}

/** Poll every active chain. Exported for tests. */
export async function pollChains(): Promise<void> {
  const invoices = await loadWatchInvoices()
  if (invoices.length === 0) return

  const byAddress = new Map<string, InvoiceRow>()
  for (const invoice of invoices) byAddress.set(invoice.deposit_address.toLowerCase(), invoice)
  const addresses = invoices.map((invoice) => invoice.deposit_address as Address)

  for (const chain of config.chains) {
    try {
      const head = await headBlock(chain)
      const finalized = head - BigInt(config.confirmations)
      const cursor = await getCursor(chain.chainId, finalized)
      if (finalized <= cursor) continue

      const transfers = await scanIncomingTransfers(chain, addresses, cursor + 1n, finalized)
      for (const transfer of transfers) {
        const invoice = byAddress.get(transfer.to.toLowerCase())
        if (!invoice) {
          console.warn(
            `[watcher] unmatched deposit on ${chain.name}: tx=${transfer.txHash} to=${transfer.to} amount=${transfer.value.toString()}`,
          )
          continue
        }
        if (invoice.status === 'cancelled') {
          console.warn(
            `[watcher] late deposit for cancelled invoice ${invoice.id}: tx=${transfer.txHash} amount=${transfer.value.toString()}`,
          )
          await recordUnmatchedPayment({
            invoiceId: invoice.id,
            chainId: chain.chainId,
            amountMicro: transfer.value,
            txHash: transfer.txHash,
            logIndex: transfer.logIndex,
            blockNumber: transfer.blockNumber,
            fromAddress: transfer.from,
          })
          continue
        }
        if (invoice.status !== 'open') {
          console.warn(
            `[watcher] late deposit for ${invoice.status} invoice ${invoice.id}: tx=${transfer.txHash} amount=${transfer.value.toString()}`,
          )
        }
        await ingestPayment({
          invoiceId: invoice.id,
          chainId: chain.chainId,
          amountMicro: transfer.value,
          txHash: transfer.txHash,
          logIndex: transfer.logIndex,
          blockNumber: transfer.blockNumber,
          fromAddress: transfer.from,
        })
      }
      await reconcileBalances(chain, invoices, finalized)
      await setCursor(chain.chainId, finalized)
    } catch (error) {
      console.warn(`[watcher] ${chain.name} poll failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export async function tick(): Promise<void> {
  if (busy) return
  busy = true
  try {
    await recoverDetectedPayments(await finalizedHeads())
    if (config.mode === 'live') {
      await pollChains()
      await pollWalletDeposits()
    }
    await expireDueInvoices()
    await processPendingSweeps()
    await deliverDue()
  } catch (error) {
    console.warn(`[watcher] tick failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    busy = false
  }
}

export function startBackgroundLoops(): () => void {
  const timer = setInterval(() => {
    void tick()
  }, config.pollIntervalMs)
  void tick()
  return () => clearInterval(timer)
}

/** Test helper: read the stored cursor for a chain, if any. */
export async function readCursor(chainId: number): Promise<bigint | null> {
  const rows = await sql`select last_block from chain_cursors where chain_id = ${chainId} limit 1`
  const row = rows[0]
  return row ? BigInt(String(row.last_block)) : null
}

export { getCursor, setCursor }
