/**
 * Settlement worker: consolidates confirmed invoice payments to the Arc treasury.
 *
 * simulate: records simulated refs (never a fake tx hash) and marks the sweep done.
 * live:     forwarder → hub → operator EOA → CCTP burn → attestation → mint on Arc.
 *
 * The live path needs deployed contracts (FACTORY_ADDRESS, FORWARDER_IMPL_ADDRESS),
 * a hub per chain, ARC_TREASURY_ADDRESS and a funded OPERATOR_PRIVATE_KEY.
 */

import { erc20Abi, type Address, type Hex } from 'viem'
import { config } from './config'
import { getChainById } from './chains'
import { sql } from './db'
import { emitEvent } from './webhooks'
import { mustGetInvoice } from './invoices'
import { toMicro } from './money'
import {
  addressToBytes32,
  cctpContracts,
  factoryAbi,
  getPublicClient,
  getWalletClient,
  hubAbi,
  messageTransmitterV2Abi,
  operatorAddress,
  tokenMessengerV2Abi,
  waitForAttestation,
} from './rpc'
import type { SweepRow } from './types'

const EMPTY_CALLER = `0x${'0'.repeat(64)}` as Hex
const FINALITY_FINALIZED = 2000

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

async function completeSweep(sweep: SweepRow, txHashes: string[], simulated: boolean): Promise<void> {
  await setSweepStatus(sweep.id, 'completed', txHashes)
  await markPaymentsSwept(sweep.invoice_id, sweep.source_chain_id, 'swept')
  await emitEvent('sweep.completed', sweep.id, {
    invoice_id: sweep.invoice_id,
    source_chain_id: sweep.source_chain_id,
    amount: sweep.amount_micro.toString(),
    tx_hashes: txHashes,
    simulated,
  })
}

async function failSweep(sweep: SweepRow, error: unknown, txHashes: string[]): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  const current = await sql`select status from sweeps where id = ${sweep.id} limit 1`
  if (current[0]?.status === 'submitted') {
    await markSweepForReconciliation(sweep, txHashes[txHashes.length - 1] ?? '', error, txHashes)
    return
  }
  await setSweepStatus(sweep.id, 'failed', txHashes, message)
  await markPaymentsSwept(sweep.invoice_id, sweep.source_chain_id, 'sweep_failed')
  await emitEvent('sweep.failed', sweep.id, {
    invoice_id: sweep.invoice_id,
    source_chain_id: sweep.source_chain_id,
    amount: sweep.amount_micro.toString(),
    error: message,
    tx_hashes: txHashes,
  })
}

/**
 * Funds already left the source chain (burn submitted). The sweep must stay
 * `submitted` for reconciliation; never downgrade it to failed or touch payments.
 */
async function markSweepForReconciliation(sweep: SweepRow, burnHash: string, error: unknown, txHashes: string[]): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  await sql`
    update sweeps
    set error = ${message}, tx_hashes = ${JSON.stringify(txHashes)}::jsonb, updated_at = now()
    where id = ${sweep.id}
  `
  await emitEvent('sweep.reconciliation_required', sweep.id, {
    invoice_id: sweep.invoice_id,
    source_chain_id: sweep.source_chain_id,
    amount: sweep.amount_micro.toString(),
    error: message,
    burn_tx: burnHash,
    tx_hashes: txHashes,
  })
}

async function runLiveSweep(sweep: SweepRow, txHashes: string[]): Promise<void> {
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

  const sweepHash = await wallet.writeContract({ address: factory, abi: factoryAbi, functionName: 'sweep', args: [salt, chain.usdc] })
  await pub.waitForTransactionReceipt({ hash: sweepHash })
  txHashes.push(sweepHash)

  if (chain.isHub) {
    const payoutHash = await wallet.writeContract({
      address: hubAddress,
      abi: hubAbi,
      functionName: 'payout',
      args: [salt, chain.usdc, treasury, amount],
    })
    await pub.waitForTransactionReceipt({ hash: payoutHash })
    txHashes.push(payoutHash)
    await completeSweep(sweep, txHashes, false)
    return
  }

  const operator = operatorAddress()
  const payoutHash = await wallet.writeContract({
    address: hubAddress,
    abi: hubAbi,
    functionName: 'payout',
    args: [salt, chain.usdc, operator, amount],
  })
  await pub.waitForTransactionReceipt({ hash: payoutHash })
  txHashes.push(payoutHash)

  const { messenger, transmitter } = cctpContracts(config.network)
  const approveHash = await wallet.writeContract({ address: chain.usdc, abi: erc20Abi, functionName: 'approve', args: [messenger, amount] })
  await pub.waitForTransactionReceipt({ hash: approveHash })
  txHashes.push(approveHash)

  const burnHash = await wallet.writeContract({
    address: messenger,
    abi: tokenMessengerV2Abi,
    functionName: 'depositForBurn',
    args: [amount, config.hub.cctpDomain, addressToBytes32(treasury as Address), chain.usdc, EMPTY_CALLER, 0n, FINALITY_FINALIZED],
  })
  txHashes.push(burnHash)

  await setSweepStatus(sweep.id, 'submitted', txHashes)
  await emitEvent('sweep.submitted', sweep.id, {
    invoice_id: sweep.invoice_id,
    source_chain_id: sweep.source_chain_id,
    amount: amount.toString(),
    burn_tx: burnHash,
  })
  await pub.waitForTransactionReceipt({ hash: burnHash })

  try {
    const attestation = await waitForAttestation(config.network, chain.cctpDomain, burnHash)
    const arcWallet = getWalletClient(config.hub)
    const mintHash = await arcWallet.writeContract({
      address: transmitter,
      abi: messageTransmitterV2Abi,
      functionName: 'receiveMessage',
      args: [attestation.message, attestation.attestation],
    })
    await getPublicClient(config.hub).waitForTransactionReceipt({ hash: mintHash })
    txHashes.push(mintHash)

    await completeSweep(sweep, txHashes, false)
  } catch (error) {
    // The burn is already on-chain. Stay `submitted` and surface a
    // reconciliation event rather than marking the sweep failed.
    await markSweepForReconciliation(sweep, burnHash, error, txHashes)
  }
}

async function runSweep(sweep: SweepRow): Promise<void> {
  if (config.mode === 'simulate' || config.addressMode === 'demo') {
    const refs = [`sim:sweep:${sweep.id}`, `sim:bridge:${sweep.id}`]
    await setSweepStatus(sweep.id, 'completed', refs)
    await markPaymentsSwept(sweep.invoice_id, sweep.source_chain_id, 'swept')
    await emitEvent('sweep.completed', sweep.id, {
      invoice_id: sweep.invoice_id,
      source_chain_id: sweep.source_chain_id,
      amount: sweep.amount_micro.toString(),
      tx_hashes: refs,
      simulated: true,
    })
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
  // Recover sweeps whose worker died mid-run.
  await sql`update sweeps set status = 'pending' where status = 'processing' and updated_at < now() - interval '15 minutes'`

  // Atomically claim a batch so multiple instances never sweep the same row.
  const rows = await sql`
    with claimed as (
      select id from sweeps
      where status = 'pending'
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
