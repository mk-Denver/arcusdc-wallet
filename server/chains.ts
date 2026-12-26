/**
 * Chain registry.
 *
 * Only Arc is registered today. Adding another EVM chain later is:
 *   1. Insert a ChainDefinition in CHAINS (testnet + mainnet ids, USDC, RPC, gas metadata).
 *   2. Provide RPC_URL_<chainId> (and hub/factory addresses if live settlement needs them).
 *   3. If the new chain's gas token or settlement path differs from Arc, fill nativeGas
 *      and, if needed, a chain-specific settlement strategy in the dispatcher.
 *
 * Business logic, the DB schema, and API types key off chain id / chain key rather
 * than Arc-only constants. CCTP domains are intentionally absent: this gateway
 * settles USDC on the chain where it was received.
 */

export type NetworkKind = 'testnet' | 'mainnet'

/** Native gas token + fee-floor metadata. Keep chain-specific numbers here. */
export interface NativeGasConfig {
  name: string
  symbol: string
  /** Native accounting decimals (18 on EVM, including Arc's USDC gas). */
  decimals: number
  /**
   * True when gas is paid in the same asset as invoice payments.
   * Arc: native USDC (18 decimals) and the ERC-20 interface (6 decimals) share one balance.
   */
  sharedWithPaymentToken: boolean
  /** Minimum maxFeePerGas in native wei. 0n means "no extra floor beyond the RPC quote". */
  minFeePerGasWei: bigint
  /** Suggested EIP-1559 tip when the RPC does not return one. */
  defaultPriorityFeePerGasWei: bigint
}

export interface ChainNetworkDefinition {
  chainId: number
  name: string
  rpc: string
  explorer: string
  usdc: `0x${string}`
}

export interface ChainDefinition {
  key: string
  usdcDecimals: number
  nativeGas: NativeGasConfig
  /**
   * Optional system emitter for native-asset Transfer logs.
   * Arc: `0xffffFFFfFFffffffffffffffFfFFFfffFFFfFFfE` emits 18-decimal USDC transfers.
   * Leave unset on chains where native sends are not invoice payments.
   */
  nativeTransferEmitter?: `0x${string}`
  networks: Record<NetworkKind, ChainNetworkDefinition>
}

/**
 * Registered chains. Arc is the sole entry; append more keys to support additional
 * EVM networks without changing invoices, payments, webhooks, or the schema.
 */
export const CHAINS = {
  arc: {
    key: 'arc',
    usdcDecimals: 6,
    nativeGas: {
      name: 'USDC',
      symbol: 'USDC',
      decimals: 18,
      sharedWithPaymentToken: true,
      minFeePerGasWei: 20_000_000_000n, // 20 gwei floor
      defaultPriorityFeePerGasWei: 1_000_000_000n, // 1 gwei tip
    },
    nativeTransferEmitter: '0xffffFFFfFFffffffffffffffFfFFFfffFFFfFFfE',
    networks: {
      testnet: {
        chainId: 5042002,
        name: 'Arc Testnet',
        rpc: 'https://rpc.testnet.arc.io',
        explorer: 'https://explorer.testnet.arc.io',
        usdc: '0x3600000000000000000000000000000000000000',
      },
      mainnet: {
        chainId: 5042,
        name: 'Arc',
        rpc: 'https://rpc.mainnet.arc.io',
        explorer: 'https://explorer.arc.io',
        usdc: '0x3600000000000000000000000000000000000000',
      },
    },
  },
} as const satisfies Record<string, ChainDefinition>

export type ChainKey = keyof typeof CHAINS

/** Runtime view of one registered chain on the active network. */
export interface ChainConfig {
  key: ChainKey
  chainId: number
  name: string
  network: NetworkKind
  usdc: `0x${string}`
  usdcDecimals: number
  explorer: string
  rpc: string
  nativeGas: NativeGasConfig
  nativeTransferEmitter: `0x${string}` | null
}

export function registeredChainKeys(): ChainKey[] {
  return Object.keys(CHAINS) as ChainKey[]
}

export function getChainDefinition(key: string): ChainDefinition | undefined {
  if (key in CHAINS) return CHAINS[key as ChainKey]
  return undefined
}

export function resolveChain(key: ChainKey, network: NetworkKind): ChainConfig {
  const definition = CHAINS[key]
  const net = definition.networks[network]
  return {
    key,
    chainId: net.chainId,
    name: net.name,
    network,
    usdc: net.usdc,
    usdcDecimals: definition.usdcDecimals,
    explorer: net.explorer,
    rpc: net.rpc,
    nativeGas: definition.nativeGas,
    nativeTransferEmitter: definition.nativeTransferEmitter ?? null,
  }
}

export function chainsForNetwork(network: NetworkKind): ChainConfig[] {
  return registeredChainKeys().map((key) => resolveChain(key, network))
}

export function allResolvedChains(): ChainConfig[] {
  return registeredChainKeys().flatMap((key) => [resolveChain(key, 'testnet'), resolveChain(key, 'mainnet')])
}

export function getChainById(chainId: number): ChainConfig | undefined {
  return allResolvedChains().find((chain) => chain.chainId === chainId)
}

export function getChainByKey(key: string, network: NetworkKind): ChainConfig | undefined {
  if (!(key in CHAINS)) return undefined
  return resolveChain(key as ChainKey, network)
}

/**
 * Resolve a PAYMENTS_CHAINS token: chain key (`arc`) or EVM chain id (`5042002`).
 * The id must belong to `network`.
 */
export function resolveChainToken(token: string, network: NetworkKind): ChainConfig {
  const trimmed = token.trim()
  const byKey = getChainByKey(trimmed.toLowerCase(), network)
  if (byKey) return byKey

  const chainId = Number(trimmed)
  if (!Number.isInteger(chainId)) {
    throw new Error(`PAYMENTS_CHAINS references unknown chain "${token}"`)
  }
  const chain = getChainById(chainId)
  if (!chain) throw new Error(`PAYMENTS_CHAINS references unknown chain id ${chainId}`)
  if (chain.network !== network) {
    throw new Error(`Chain ${chainId} (${chain.name}) is not a ${network} chain`)
  }
  return chain
}

/**
 * Settlement / treasury chain. Today that is Arc, the only registered chain.
 * When more chains are added, keep paying out to this chain's treasury unless a
 * chain-specific settlement strategy is introduced.
 */
export function settlementChain(network: NetworkKind): ChainConfig {
  return resolveChain('arc', network)
}

/** Back-compat alias used by older call sites. */
export function hubChain(network: NetworkKind): ChainConfig {
  return settlementChain(network)
}

export function chainByNetwork(network: NetworkKind): ChainConfig[] {
  return chainsForNetwork(network)
}

export function allChains(): ChainConfig[] {
  return allResolvedChains()
}
