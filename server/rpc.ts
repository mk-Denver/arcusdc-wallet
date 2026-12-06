/**
 * Chain access: viem public/wallet clients, USDC Transfer log scanning, and the
 * minimal contract ABIs the gateway calls (forwarder factory, hub, CCTP v2).
 */

import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  pad,
  parseAbi,
  parseAbiItem,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { config } from './config'
import type { ChainDef } from './chains'

function nativeSymbol(chain: ChainDef): string {
  if (chain.isHub) return 'USDC'
  if (chain.chainId === 137 || chain.chainId === 80002) return 'POL'
  if (chain.chainId === 43114 || chain.chainId === 43113) return 'AVAX'
  return 'ETH'
}

function rpcUrl(chain: ChainDef): string {
  return process.env[`RPC_URL_${chain.chainId}`] ?? chain.rpc
}

function viemChain(chain: ChainDef) {
  return defineChain({
    id: chain.chainId,
    name: chain.name,
    nativeCurrency: { name: nativeSymbol(chain), symbol: nativeSymbol(chain), decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl(chain)] } },
  })
}

const publicClients = new Map<number, PublicClient>()

export function getPublicClient(chain: ChainDef): PublicClient {
  const existing = publicClients.get(chain.chainId)
  if (existing) return existing
  const client = createPublicClient({ chain: viemChain(chain), transport: http(rpcUrl(chain), { timeout: 20_000 }) })
  publicClients.set(chain.chainId, client)
  return client
}

export function getWalletClient(chain: ChainDef) {
  if (!config.operatorPrivateKey) throw new Error('OPERATOR_PRIVATE_KEY is not configured')
  const account = privateKeyToAccount(config.operatorPrivateKey as Hex)
  return createWalletClient({ account, chain: viemChain(chain), transport: http(rpcUrl(chain), { timeout: 30_000 }) })
}

export function operatorAddress(): Address {
  if (!config.operatorPrivateKey) throw new Error('OPERATOR_PRIVATE_KEY is not configured')
  return privateKeyToAccount(config.operatorPrivateKey as Hex).address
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

export const tokenMessengerV2Abi = parseAbi([
  'function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold) returns (uint64)',
])

export const messageTransmitterV2Abi = parseAbi([
  'function receiveMessage(bytes message, bytes attestation) returns (bool)',
])

export function cctpContracts(network: 'testnet' | 'mainnet'): { messenger: Address; transmitter: Address; irisApi: string } {
  if (network === 'mainnet') {
    return {
      messenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
      transmitter: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
      irisApi: 'https://iris-api.circle.com',
    }
  }
  return {
    messenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
    transmitter: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275',
    irisApi: 'https://iris-api-sandbox.circle.com',
  }
}

export interface IncomingTransfer {
  txHash: Hex
  logIndex: number
  blockNumber: bigint
  from: Address
  to: Address
  value: bigint
}

/** Scan USDC Transfer logs to any of `addresses` in [fromBlock, toBlock]. */
export async function scanIncomingTransfers(
  chain: ChainDef,
  addresses: Address[],
  fromBlock: bigint,
  toBlock: bigint,
): Promise<IncomingTransfer[]> {
  if (addresses.length === 0 || toBlock < fromBlock) return []
  const client = getPublicClient(chain)
  const logs = await client.getLogs({
    address: chain.usdc,
    event: TRANSFER_EVENT,
    args: { to: addresses },
    fromBlock,
    toBlock,
  })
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
      },
    ]
  })
}

export async function headBlock(chain: ChainDef): Promise<bigint> {
  return getPublicClient(chain).getBlockNumber()
}

export function addressToBytes32(address: Address): Hex {
  return pad(address, { size: 32 })
}

export interface Attestation {
  message: Hex
  attestation: Hex
}

/** Poll Circle's attestation service until the burn message is attested. */
export async function waitForAttestation(
  network: 'testnet' | 'mainnet',
  sourceDomain: number,
  burnTxHash: Hex,
  timeoutMs = 300_000,
): Promise<Attestation> {
  const { irisApi } = cctpContracts(network)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await fetch(`${irisApi}/v2/messages/${sourceDomain}?transactionHash=${burnTxHash}`, {
      signal: AbortSignal.timeout(20_000),
    })
    if (res.ok) {
      const body = (await res.json()) as { messages?: Array<{ status?: string; message?: string; attestation?: string }> }
      const message = body.messages?.find((m) => m.status === 'complete' && m.message && m.attestation)
      if (message?.message && message.attestation) {
        return { message: message.message as Hex, attestation: message.attestation as Hex }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
  throw new Error(`Attestation timed out for ${burnTxHash}`)
}
