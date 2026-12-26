/**
 * Settlement worker: consolidates confirmed invoice payments to the treasury.
 *
 * simulate: records a simulated ref (never a fake tx hash) and marks the sweep done.
 * live:     factory.sweep → hub.payout to the treasury on the payment's chain.
 *
 * Same-chain payout is the default strategy. A future chain whose treasury lives
 * elsewhere would plug in a settlement strategy here; CCTP is not used.
 *
 * Live mode needs FACTORY_ADDRESS, FORWARDER_IMPL_ADDRESS, a hub per chain,
 * ARC_TREASURY_ADDRESS and a funded OPERATOR_PRIVATE_KEY. On Arc, operator gas
 * is USDC (native 18-decimal balance shared with the ERC-20 interface) and
 * maxFeePerGas is floored by the chain registry.
 */

import type { Hex } from 'viem'
import { config } from './config'
import { getChainById } from './chains'
import { sql } from './db'
import { emitEvent } from './webhooks'
import { mustGetInvoice } from './invoices'
import { creditWalletFromSweep } from './wallet'
import { toMicro } from './money'
import {
  assertOperatorGas,
  assertSuccessfulReceipt,
  factoryAbi,
  getPublicClient,
  getWalletClient,
  hubAbi,
  operatorAddress,
} from './rpc'
import { withGasMargin } from './gas'
import type { SweepRow } from './types'

async function setSweepStatus(id: string, status: string, txHashes: string[], error: string | null = null): Promise<void> {
  await sql`
    update sweeps
    set status = ${status}, tx_hashes = ${JSON.stringify(txHashes)}::jsonb, error = ${error}, updated_at = now()
    where id = ${id}
  `
}

async function markPaymentsSwept(invoiceId: string, chainId: number, status: 'swept' | 'sweep_failed'): Promise<void> {
  await sql`
    update payments set status = ${status}
    where invoice_id = ${invoiceId} and chain_id = ${chainId} and status = 'confirmed'
  `
}

async function completeSweep(
  sweep: SweepRow,
  txHashes: string[],
  simulated: boolean,
  sweepBlockNumber: bigint | null = null,
): Promise<void> {
  const blockValue = sweepBlockNumber === null ? null : sweepBlockNumber.toString()
  await sql.begin(async (tx) => {
    const db = tx as typeof sql
    await db`select id from invoices where id = ${sweep.invoice_id} for update`
    await db`
      update sweeps
      set status = 'completed', tx_hashes = ${JSON.stringify(txHashes)}::jsonb, error = null,
          block_number = ${blockValue}, updated_at = now()
      where id = ${sweep.id}
    `
    await db`
      update payments
      set status = 'swept', swept_block_number = ${blockValue}
      where invoice_id = ${sweep.invoice_id} and chain_id = ${sweep.source_chain_id} and status = 'confirmed'
    `
  })
  await emitEvent('sweep.completed', sweep.id, {
    invoice_id: sweep.invoice_id,
    source_chain_id: sweep.source_chain_id,
    chain_id: sweep.source_chain_id,
    amount: sweep.amount_micro.toString(),
    tx_hashes: txHashes,
    simulated,
  })
  try {
    await creditWalletFromSweep(sweep, simulated)
  } catch (error) {
    console.warn(
      `[dispatcher] wallet credit failed for sweep ${sweep.id}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function failSweep(sweep: SweepRow, error: unknown, txHashes: string[]): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  const current = await sql`select status from sweeps where id = ${sweep.id} limit 1`
  if (current[0]?.status === 'submitted' || txHashes.length > 0) {
    await markSweepForReconciliation(sweep, error, txHashes)
    return
  }
  await setSweepStatus(sweep.id, 'failed', txHashes, message)
  await markPaymentsSwept(sweep.invoice_id, sweep.source_chain_id, 'sweep_failed')
  await emitEvent('sweep.failed', sweep.id, {
    invoice_id: sweep.invoice_id,
    source_chain_id: sweep.source_chain_id,
    chain_id: sweep.source_chain_id,
    amount: sweep.amount_micro.toString(),
    error: message,
    tx_hashes: txHashes,
  })
}

/**
 * At least one settlement tx landed. Keep the sweep `submitted` so an operator
 * can finish payout / recover funds; do not mark payments swept.
 */
async function markSweepForReconciliation(sweep: SweepRow, error: unknown, txHashes: string[]): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  await sql`
    update sweeps
    set status = 'submitted', error = ${message}, tx_hashes = ${JSON.stringify(txHashes)}::jsonb, updated_at = now()
    where id = ${sweep.id}
  `
  await emitEvent('sweep.reconciliation_required', sweep.id, {
    invoice_id: sweep.invoice_id,
    source_chain_id: sweep.source_chain_id,
    chain_id: sweep.source_chain_id,
    amount: sweep.amount_micro.toString(),
    error: message,
    tx_hashes: txHashes,
  })
}

/**
 * Same-chain settlement: pull USDC from the invoice forwarder into the hub,
 * then pay the treasury. Used for Arc today and for any future chain whose
 * treasury is on the same network as the deposit.
 */
async function settleSameChain(sweep: SweepRow, txHashes: string[]): Promise<void> {
  const chain = getChainById(sweep.source_chain_id)
  if (!chain) throw new Error(`Unknown chain ${sweep.source_chain_id}`)
  const invoice = await mustGetInvoice(sweep.invoice_id)
  const amount = toMicro(sweep.amount_micro)

  const factory = config.factory
  const impl = config.forwarderImpl
  const treasury = config.treasury
  const hubAddress = config.hubAddresses.get(chain.chainId)
  if (!factory || !impl || !treasury || !hubAddress) {
    throw new Error(`Live sweep for ${chain.name} needs FACTORY_ADDRESS, FORWARDER_IMPL_ADDRESS, ARC_TREASURY_ADDRESS and HUB_ADDRESS_${chain.chainId}`)
  }
  if (config.addressMode !== 'factory') throw new Error('Deposit addresses are demo-mode; refusing live sweep')

  const wallet = getWalletClient(chain)
  const pub = getPublicClient(chain)
  const salt = invoice.salt as Hex
  const operator = operatorAddress()

  const sweepGas = withGasMargin(
    await pub.estimateContractGas({
      account: operator,
      address: factory,
      abi: factoryAbi,
      functionName: 'sweep',
      args: [salt, chain.usdc],
    }),
  )
  const sweepFees = await assertOperatorGas(chain, sweepGas)

  const sweepHash = await wallet.writeContract({
    address: factory,
    abi: factoryAbi,
    functionName: 'sweep',
    args: [salt, chain.usdc],
    maxFeePerGas: sweepFees.maxFeePerGas,
    maxPriorityFeePerGas: sweepFees.maxPriorityFeePerGas,
  })
  txHashes.push(sweepHash)
  await setSweepStatus(sweep.id, 'submitted', txHashes)
  const sweepReceipt = await pub.waitForTransactionReceipt({ hash: sweepHash })
  assertSuccessfulReceipt(sweepReceipt, 'sweep', sweepHash)

  await emitEvent('sweep.submitted', sweep.id, {
    invoice_id: sweep.invoice_id,
    source_chain_id: sweep.source_chain_id,
    chain_id: sweep.source_chain_id,
    amount: amount.toString(),
    sweep_tx: sweepHash,
  })

  const payoutGas = withGasMargin(
    await pub.estimateContractGas({
      account: operator,
      address: hubAddress,
      abi: hubAbi,
      functionName: 'payout',
      args: [salt, chain.usdc, treasury, amount],
    }),
  )
  const payoutFees = await assertOperatorGas(chain, payoutGas)

  const payoutHash = await wallet.writeContract({
    address: hubAddress,
    abi: hubAbi,
    functionName: 'payout',
    args: [salt, chain.usdc, treasury, amount],
    maxFeePerGas: payoutFees.maxFeePerGas,
    maxPriorityFeePerGas: payoutFees.maxPriorityFeePerGas,
  })
  txHashes.push(payoutHash)
  await setSweepStatus(sweep.id, 'submitted', txHashes)
  const payoutReceipt = await pub.waitForTransactionReceipt({ hash: payoutHash })
  assertSuccessfulReceipt(payoutReceipt, 'payout', payoutHash)
  await completeSweep(sweep, txHashes, false, sweepReceipt.blockNumber ?? null)
}

export function sweepChainSupported(chainId: number): boolean {
  const chain = getChainById(chainId)
  return Boolean(chain && config.chains.some((active) => active.chainId === chain.chainId))
}

async function runLiveSweep(sweep: SweepRow, txHashes: string[]): Promise<void> {
  // Same-chain payout is the default. A future chain that cannot pay the
  // treasury locally would branch here on chain.key with its own strategy.
  await settleSameChain(sweep, txHashes)
}

export async function holdLegacySweeps(): Promise<number> {
  const activeIds = config.chains.map((chain) => chain.chainId)
  if (activeIds.length === 0) return 0
  const rows = await sql`
    update sweeps
    set status = 'legacy_hold',
        error = 'held: unsupported or removed chain',
        updated_at = now()
    where status in ('pending', 'processing')
      and source_chain_id not in ${sql(activeIds)}
    returning id, source_chain_id
  `
  for (const row of rows) {
    console.warn(`[dispatcher] holding legacy sweep ${row.id} for unsupported chain ${row.source_chain_id}`)
  }
  return rows.length
}

async function skipUnsupportedSweep(sweep: SweepRow): Promise<boolean> {
  if (sweepChainSupported(sweep.source_chain_id)) return false
  console.warn(
    `[dispatcher] holding sweep ${sweep.id}: chain ${sweep.source_chain_id} is unknown or no longer active`,
  )
  await sql`
    update sweeps
    set status = 'legacy_hold', error = ${`held: unsupported chain ${sweep.source_chain_id}`}, updated_at = now()
    where id = ${sweep.id}
  `
  return true
}

async function runSweep(sweep: SweepRow): Promise<void> {
  if (await skipUnsupportedSweep(sweep)) return

  if (config.mode === 'simulate' || config.addressMode === 'demo') {
    const refs = [`sim:sweep:${sweep.id}`]
    await completeSweep(sweep, refs, true, null)
    return
  }

  const txHashes: string[] = []
  try {
    await runLiveSweep(sweep, txHashes)
  } catch (error) {
    await failSweep(sweep, error, txHashes)
  }
}

/** Process queued (pending) sweeps. Submitted sweeps await manual reconciliation. */
export async function processPendingSweeps(limit = 5): Promise<void> {
  await sql`update sweeps set status = 'pending' where status = 'processing' and updated_at < now() - interval '15 minutes'`
  await holdLegacySweeps()

  const activeIds = config.chains.map((chain) => chain.chainId)
  if (activeIds.length === 0) return

  const rows = await sql`
    with claimed as (
      select id from sweeps
      where status = 'pending'
        and source_chain_id in ${sql(activeIds)}
      order by created_at
      limit ${limit}
      for update skip locked
    )
    update sweeps s
    set status = 'processing', updated_at = now()
    from claimed c
    where s.id = c.id
    returning s.*
  `
  for (const row of rows as SweepRow[]) {
    await runSweep(row)
  }
}
