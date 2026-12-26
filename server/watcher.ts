/**
 * Deposit watcher: scans USDC Transfer logs to open invoices' deposit addresses on
 * every configured chain, records + confirms matured payments, then settles sweeps.
 *
 * Scanning only up to `head - CONFIRMATIONS` is what enforces finality. On first run
 * for a chain the cursor starts at the current head (historical deposits are not
 * replayed). Simulate mode does not scan chains; POST /v1/dev/pay drives payments.
 *
 * Logs are filtered by the chain's USDC ERC-20 address. On Arc that contract is the
 * 6-decimal interface of the native USDC balance; matching the emitter avoids
 * double-counting the 18-decimal system Transfer.
 */

import type { Address } from 'viem'
import { config } from './config'
import { sql } from './db'
import { expireDueInvoices } from './invoices'
import { confirmPayment, recordPayment } from './payments'
import { processPendingSweeps } from './dispatcher'
import { headBlock, scanIncomingTransfers } from './rpc'
import { deliverDue } from './webhooks'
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

/** Poll every active chain. Exported for tests. */
export async function pollChains(): Promise<void> {
  const open = await sql`select * from invoices where status = 'open' and expires_at > now()`
  const invoices = open as InvoiceRow[]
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
        if (!invoice) continue
        const payment = await recordPayment({
          invoiceId: invoice.id,
          chainId: chain.chainId,
          amountMicro: transfer.value,
          txHash: transfer.txHash,
          logIndex: transfer.logIndex,
          blockNumber: transfer.blockNumber,
          fromAddress: transfer.from,
        })
        if (payment) await confirmPayment(payment.id)
      }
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
    await expireDueInvoices()
    if (config.mode === 'live') await pollChains()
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
