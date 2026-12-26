/**
 * Chain access: viem public/wallet clients, USDC Transfer log scanning, and the
 * minimal contract ABIs the gateway calls (forwarder factory + custody hub).
 *
 * Clients are keyed by chain id so another registered EVM chain can reuse the
 * same helpers. Gas fee floors and native-token metadata come from the chain
 * registry via server/gas.ts.
 */

import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  http,
  parseAbi,
  parseAbiItem,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { config } from './config'
import type { ChainConfig } from './chains'
import {
  clampMaxFeePerGas,
  clampPriorityFeePerGas,
  formatNativeGas,
  hasNativeGasFor,
  nativeWeiToPaymentMicro,
  withGasMargin,
} from './gas'

export function rpcUrl(chain: ChainConfig): string {
  return process.env[`RPC_URL_${chain.chainId}`] ?? process.env[`RPC_URL_${chain.key.toUpperCase()}`] ?? process.env.RPC_URL ?? chain.rpc
}

function viemChain(chain: ChainConfig) {
  return defineChain({
    id: chain.chainId,
    name: chain.name,
    nativeCurrency: {
      name: chain.nativeGas.name,
      symbol: chain.nativeGas.symbol,
      decimals: chain.nativeGas.decimals,
    },
    rpcUrls: { default: { http: [rpcUrl(chain)] } },
  })
}

const publicClients = new Map<number, PublicClient>()

export function getPublicClient(chain: ChainConfig): PublicClient {
  const existing = publicClients.get(chain.chainId)
  if (existing) return existing
  const client = createPublicClient({ chain: viemChain(chain), transport: http(rpcUrl(chain), { timeout: 20_000 }) })
  publicClients.set(chain.chainId, client)
  return client
}

export function getWalletClient(chain: ChainConfig) {
  if (!config.operatorPrivateKey) throw new Error('OPERATOR_PRIVATE_KEY is not configured')
  const account = privateKeyToAccount(config.operatorPrivateKey as Hex)
  return createWalletClient({ account, chain: viemChain(chain), transport: http(rpcUrl(chain), { timeout: 30_000 }) })
}

export function operatorAddress(): Address {
  if (!config.operatorPrivateKey) throw new Error('OPERATOR_PRIVATE_KEY is not configured')
  return privateKeyToAccount(config.operatorPrivateKey as Hex).address
}

/** Key that can spend the wallet balance. Prefers WALLET_PRIVATE_KEY. */
export function walletSigningKey(): Hex | undefined {
  const key = config.walletPrivateKey ?? config.operatorPrivateKey
  return key ? (key as Hex) : undefined
}

export function walletSignerAddress(): Address | undefined {
  const key = walletSigningKey()
  return key ? privateKeyToAccount(key).address : undefined
}

export function getWalletSignerClient(chain: ChainConfig) {
  const key = walletSigningKey()
  if (!key) throw new Error('WALLET_PRIVATE_KEY or OPERATOR_PRIVATE_KEY is not configured')
  const account = privateKeyToAccount(key)
  return createWalletClient({ account, chain: viemChain(chain), transport: http(rpcUrl(chain), { timeout: 30_000 }) })
}

export const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')

export const factoryAbi = parseAbi([
  'function predict(bytes32 accountId) view returns (address)',
  'function deploy(bytes32 accountId) returns (address)',
  'function sweep(bytes32 accountId, address token)',
  'function implementation() view returns (address)',
])

export const hubAbi = parseAbi([
  'function depositFor(bytes32 accountId, address token, uint256 amount)',
  'function payout(bytes32 accountId, address token, address to, uint256 amount)',
  'function supportedToken(address token) view returns (bool)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function OPERATOR_ROLE() view returns (bytes32)',
  'function paused() view returns (bool)',
])

export interface IncomingTransfer {
  txHash: Hex
  logIndex: number
  blockNumber: bigint
  from: Address
  to: Address
  value: bigint
}

export interface FeeParams {
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
}

/** Quote EIP-1559 fees and apply the chain's maxFeePerGas floor. */
export async function estimateFees(chain: ChainConfig): Promise<FeeParams> {
  const client = getPublicClient(chain)
  const fees = await client.estimateFeesPerGas()
  const suggested = fees.maxFeePerGas ?? (await client.getGasPrice())
  const maxFeePerGas = clampMaxFeePerGas(chain, suggested)
  return {
    maxFeePerGas,
    maxPriorityFeePerGas: clampPriorityFeePerGas(chain, fees.maxPriorityFeePerGas, maxFeePerGas),
  }
}

/** Native gas balance (18-decimal USDC on Arc). */
export async function getNativeBalance(chain: ChainConfig, address: Address): Promise<bigint> {
  return getPublicClient(chain).getBalance({ address })
}

/**
 * ERC-20 USDC balance in payment micro units (6 decimals).
 * Pass `blockNumber` to read a historical/finalized balance. Callers that credit
 * deposits must use the finalized height, not `latest`.
 */
export async function getUsdcBalance(chain: ChainConfig, address: Address, blockNumber?: bigint): Promise<bigint> {
  return getPublicClient(chain).readContract({
    address: chain.usdc,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [address],
    ...(blockNumber === undefined ? {} : { blockNumber }),
  })
}

/** Historical balanceOf; returns null when the RPC cannot serve that block. */
export async function getUsdcBalanceAt(
  chain: ChainConfig,
  address: Address,
  blockNumber: bigint,
): Promise<bigint | null> {
  try {
    return await getUsdcBalance(chain, address, blockNumber)
  } catch (error) {
    console.warn(
      `[rpc] ${chain.name} balanceOf at block ${blockNumber.toString()} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}

/**
 * Ensure the operator can pay gas for `gasLimit` at the floored fee.
 * On Arc, native USDC and ERC-20 USDC are the same balance.
 */
export async function assertOperatorGas(chain: ChainConfig, gasLimit: bigint): Promise<FeeParams> {
  const operator = operatorAddress()
  const [balance, fees] = await Promise.all([getNativeBalance(chain, operator), estimateFees(chain)])
  if (!hasNativeGasFor(chain, balance, gasLimit, fees.maxFeePerGas)) {
    throw new Error(
      `Operator ${operator} has ${formatNativeGas(chain, balance)}; need at least ${formatNativeGas(chain, gasLimit * fees.maxFeePerGas)} for gas on ${chain.name}`,
    )
  }
  return fees
}

export interface RawTransferLog {
  txHash: Hex
  logIndex: number
  blockNumber: bigint
  from: Address
  to: Address
  value: bigint
  source: 'erc20' | 'native'
}

function decodeTransferLogs(
  logs: Array<{
    args: { from?: Address; to?: Address; value?: bigint }
    transactionHash: Hex | null
    logIndex: number | null
    blockNumber: bigint | null
  }>,
  source: 'erc20' | 'native',
): RawTransferLog[] {
  return logs.flatMap((log) => {
    const { from, to, value } = log.args
    if (!from || !to || value === undefined || log.transactionHash === null || log.logIndex === null) return []
    return [
      {
        txHash: log.transactionHash,
        logIndex: log.logIndex,
        blockNumber: log.blockNumber ?? 0n,
        from,
        to,
        value,
        source,
      },
    ]
  })
}

function transferKey(txHash: string, to: string, amountMicro: bigint): string {
  return `${txHash.toLowerCase()}:${to.toLowerCase()}:${amountMicro.toString()}`
}

/**
 * Merge ERC-20 (6-decimal) and native (18-decimal) Transfer logs.
 * Native values are scaled with `nativeWeiToPaymentMicro`. Cross-emitter logs
 * are paired 1-to-1 by `(tx_hash, recipient, amountMicro)` so one movement is
 * not double-counted, while distinct transfers in the same tx keep their logIndex.
 */
export function mergePaymentTransfers(chain: ChainConfig, erc20: RawTransferLog[], native: RawTransferLog[]): IncomingTransfer[] {
  const merged: IncomingTransfer[] = []
  const unmatchedErc20 = new Map<string, number>()

  for (const log of erc20) {
    const key = transferKey(log.txHash, log.to, log.value)
    unmatchedErc20.set(key, (unmatchedErc20.get(key) ?? 0) + 1)
    merged.push({
      txHash: log.txHash,
      logIndex: log.logIndex,
      blockNumber: log.blockNumber,
      from: log.from,
      to: log.to,
      value: log.value,
    })
  }

  for (const log of native) {
    const micro = chain.nativeGas.sharedWithPaymentToken ? nativeWeiToPaymentMicro(chain, log.value) : log.value
    if (micro <= 0n) continue
    const key = transferKey(log.txHash, log.to, micro)
    const remaining = unmatchedErc20.get(key) ?? 0
    if (remaining > 0) {
      unmatchedErc20.set(key, remaining - 1)
      continue
    }
    merged.push({
      txHash: log.txHash,
      logIndex: log.logIndex,
      blockNumber: log.blockNumber,
      from: log.from,
      to: log.to,
      value: micro,
    })
  }

  return merged
}

async function scanTransferLogs(
  chain: ChainConfig,
  emitter: Address,
  addresses: Address[],
  fromBlock: bigint,
  toBlock: bigint,
  source: 'erc20' | 'native',
): Promise<RawTransferLog[]> {
  const client = getPublicClient(chain)
  const logs = await client.getLogs({
    address: emitter,
    event: TRANSFER_EVENT,
    args: { to: addresses },
    fromBlock,
    toBlock,
  })
  return decodeTransferLogs(logs, source)
}

/** Scan USDC Transfer logs to any of `addresses` in [fromBlock, toBlock]. */
export async function scanIncomingTransfers(
  chain: ChainConfig,
  addresses: Address[],
  fromBlock: bigint,
  toBlock: bigint,
): Promise<IncomingTransfer[]> {
  if (addresses.length === 0 || toBlock < fromBlock) return []
  const erc20 = await scanTransferLogs(chain, chain.usdc, addresses, fromBlock, toBlock, 'erc20')
  const native = chain.nativeTransferEmitter
    ? await scanTransferLogs(chain, chain.nativeTransferEmitter, addresses, fromBlock, toBlock, 'native')
    : []
  return mergePaymentTransfers(chain, erc20, native)
}

export function assertSuccessfulReceipt(receipt: { status: string }, label: string, hash: string): void {
  if (receipt.status !== 'success') {
    throw new Error(`${label} transaction ${hash} reverted`)
  }
}

export interface UsdcTransferQuote {
  gasLimit: bigint
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
  feeMicro: bigint
}

/** Estimate an ERC-20 USDC transfer from `from`, applying the chain fee floor. */
export async function quoteUsdcTransfer(
  chain: ChainConfig,
  from: Address,
  to: Address,
  amountMicro: bigint,
): Promise<UsdcTransferQuote> {
  const pub = getPublicClient(chain)
  const estimated = await pub.estimateContractGas({
    account: from,
    address: chain.usdc,
    abi: erc20Abi,
    functionName: 'transfer',
    args: [to, amountMicro],
  })
  const gasLimit = withGasMargin(estimated)
  const fees = await estimateFees(chain)
  const feeWei = gasLimit * fees.maxFeePerGas
  const feeMicro = chain.nativeGas.sharedWithPaymentToken ? nativeWeiToPaymentMicro(chain, feeWei) : 0n
  return {
    gasLimit,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    feeMicro,
  }
}

/**
 * Broadcast an ERC-20 USDC transfer from the wallet signer.
 * On Arc, gas is paid from the same USDC balance, so the signer must hold
 * amount + fee. Returns the hash immediately after broadcast.
 */
export async function broadcastUsdcTransfer(
  chain: ChainConfig,
  to: Address,
  amountMicro: bigint,
  quote: UsdcTransferQuote,
): Promise<Hex> {
  const wallet = getWalletSignerClient(chain)
  return wallet.writeContract({
    address: chain.usdc,
    abi: erc20Abi,
    functionName: 'transfer',
    args: [to, amountMicro],
    gas: quote.gasLimit,
    maxFeePerGas: quote.maxFeePerGas,
    maxPriorityFeePerGas: quote.maxPriorityFeePerGas,
  })
}

export async function headBlock(chain: ChainConfig): Promise<bigint> {
  return getPublicClient(chain).getBlockNumber()
}

export async function readUsdcDecimals(chain: ChainConfig): Promise<number> {
  return getPublicClient(chain).readContract({
    address: chain.usdc,
    abi: erc20Abi,
    functionName: 'decimals',
  })
}
