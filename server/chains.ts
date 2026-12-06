/**
 * Supported USDC + CCTP chains, split into mainnet and testnet.
 *
 * Every non-Arc entry is a CCTP domain: a payer can send USDC on any of them and
 * the gateway settles it to the Arc treasury. USDC addresses and CCTP domains are
 * facts — do not invent them. RPC URLs are public defaults and can be overridden
 * with `RPC_URL_<chainId>`.
 */

export type NetworkKind = 'testnet' | 'mainnet'

export interface ChainDef {
  chainId: number
  name: string
  network: NetworkKind
  isHub: boolean
  cctpDomain: number
  usdc: `0x${string}`
  explorer: string
  rpc: string
}

const TESTNET: ChainDef[] = [
  { chainId: 5042002, name: 'Arc Testnet', network: 'testnet', isHub: true, cctpDomain: 26, usdc: '0x3600000000000000000000000000000000000000', explorer: 'https://explorer.testnet.arc.io', rpc: 'https://rpc.testnet.arc.io' },
  { chainId: 11155111, name: 'Ethereum Sepolia', network: 'testnet', isHub: false, cctpDomain: 0, usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', explorer: 'https://sepolia.etherscan.io', rpc: 'https://11155111.rpc.thirdweb.com' },
  { chainId: 84532, name: 'Base Sepolia', network: 'testnet', isHub: false, cctpDomain: 6, usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', explorer: 'https://sepolia.basescan.org', rpc: 'https://sepolia.base.org' },
  { chainId: 421614, name: 'Arbitrum Sepolia', network: 'testnet', isHub: false, cctpDomain: 3, usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', explorer: 'https://sepolia.arbiscan.io', rpc: 'https://sepolia-rollup.arbitrum.io/rpc' },
  { chainId: 11155420, name: 'OP Sepolia', network: 'testnet', isHub: false, cctpDomain: 2, usdc: '0x5fd84259d66Cd46123540766Be93DFE6D43130D7', explorer: 'https://sepolia-optimistic.etherscan.io', rpc: 'https://sepolia.optimism.io' },
  { chainId: 80002, name: 'Polygon Amoy', network: 'testnet', isHub: false, cctpDomain: 7, usdc: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582', explorer: 'https://amoy.polygonscan.com', rpc: 'https://polygon-amoy.drpc.org' },
  { chainId: 43113, name: 'Avalanche Fuji', network: 'testnet', isHub: false, cctpDomain: 1, usdc: '0x5425890298aed601595a70AB815c96711a31Bc65', explorer: 'https://testnet.snowtrace.io', rpc: 'https://api.avax-test.network/ext/bc/C/rpc' },
]

const MAINNET: ChainDef[] = [
  { chainId: 5042, name: 'Arc', network: 'mainnet', isHub: true, cctpDomain: 26, usdc: '0x3600000000000000000000000000000000000000', explorer: 'https://explorer.arc.io', rpc: 'https://rpc.mainnet.arc.io' },
  { chainId: 1, name: 'Ethereum', network: 'mainnet', isHub: false, cctpDomain: 0, usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', explorer: 'https://etherscan.io', rpc: 'https://ethereum.reth.rs/rpc' },
  { chainId: 8453, name: 'Base', network: 'mainnet', isHub: false, cctpDomain: 6, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', explorer: 'https://basescan.org', rpc: 'https://mainnet.base.org' },
  { chainId: 42161, name: 'Arbitrum One', network: 'mainnet', isHub: false, cctpDomain: 3, usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', explorer: 'https://arbiscan.io', rpc: 'https://arb1.arbitrum.io/rpc' },
  { chainId: 10, name: 'OP Mainnet', network: 'mainnet', isHub: false, cctpDomain: 2, usdc: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', explorer: 'https://optimistic.etherscan.io', rpc: 'https://mainnet.optimism.io' },
  { chainId: 137, name: 'Polygon PoS', network: 'mainnet', isHub: false, cctpDomain: 7, usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', explorer: 'https://polygonscan.com', rpc: 'https://polygon.drpc.org' },
  { chainId: 43114, name: 'Avalanche', network: 'mainnet', isHub: false, cctpDomain: 1, usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', explorer: 'https://snowtrace.io', rpc: 'https://api.avax.network/ext/bc/C/rpc' },
]

export const ALL_CHAINS: Record<NetworkKind, ChainDef[]> = { testnet: TESTNET, mainnet: MAINNET }

export function allChains(): ChainDef[] {
  return [...TESTNET, ...MAINNET]
}

export function getChainById(chainId: number): ChainDef | undefined {
  return allChains().find((c) => c.chainId === chainId)
}

export function chainByNetwork(network: NetworkKind): ChainDef[] {
  return ALL_CHAINS[network]
}

export function hubChain(network: NetworkKind): ChainDef {
  const hub = ALL_CHAINS[network].find((c) => c.isHub)
  if (!hub) throw new Error(`No hub chain configured for ${network}`)
  return hub
}
