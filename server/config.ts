/**
 * Runtime configuration, read once from the environment.
 *
 * Two independent switches:
 *   PAYMENTS_NETWORK = testnet | mainnet   (which Arc network, and later which chain set)
 *   PAYMENTS_MODE    = simulate | live     (simulate never signs; live uses OPERATOR_PRIVATE_KEY)
 *
 * Active chains come from the registry in chains.ts. PAYMENTS_CHAINS optionally
 * filters by chain key or id; empty means every registered chain (Arc only today).
 *
 * Nothing here is a secret default. Keys, the operator private key and webhook
 * secrets only ever come from the environment.
 */

import { isAddress } from 'viem'
import {
  chainsForNetwork,
  resolveChainToken,
  settlementChain,
  type ChainConfig,
  type NetworkKind,
} from './chains'

export interface GatewayConfig {
  port: number
  databaseUrl: string
  publicBaseUrl: string
  network: NetworkKind
  mode: 'simulate' | 'live'
  chains: ChainConfig[]
  /** Settlement / treasury chain (Arc today). Exposed as `hub` on /v1/config. */
  hub: ChainConfig
  confirmations: number
  pollIntervalMs: number
  /** Keep scanning recently expired/cancelled invoices so CONFIRMATIONS lag cannot drop deposits. */
  paymentGraceSeconds: number
  invoiceTtlSeconds: number
  minAmountMicro: number
  maxAmountMicro: number
  rateLimitPerMin: number
  trustProxy: boolean
  allowDemoPay: boolean
  factory: `0x${string}` | undefined
  forwarderImpl: `0x${string}` | undefined
  treasury: `0x${string}` | undefined
  hubAddresses: Map<number, `0x${string}`>
  operatorPrivateKey: string | undefined
  /** Optional key that controls the wallet/treasury. Falls back to OPERATOR_PRIVATE_KEY. */
  walletPrivateKey: string | undefined
  bootstrapSecretKey: string | undefined
  bootstrapPublishableKey: string | undefined
  adminPassword: string | undefined
  adminSessionSeconds: number
  webhookUrl: string | undefined
  webhookSecret: string | undefined
  webhookAllowPrivate: boolean
  addressMode: 'factory' | 'demo'
}

function str(env: NodeJS.ProcessEnv, name: string, fallback?: string): string | undefined {
  const value = env[name]
  if (value === undefined || value === '') return fallback
  return value
}

function num(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`)
  return value
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  return raw === 'true' || raw === '1'
}

function address(env: NodeJS.ProcessEnv, name: string): `0x${string}` | undefined {
  const raw = env[name]
  if (!raw) return undefined
  if (!isAddress(raw, { strict: false })) throw new Error(`${name} is not a valid EVM address`)
  return raw as `0x${string}`
}

/** Parse configuration from an env bag. Used by the process singleton and by tests. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const network = (str(env, 'PAYMENTS_NETWORK', 'testnet') as NetworkKind)
  if (network !== 'testnet' && network !== 'mainnet') {
    throw new Error('PAYMENTS_NETWORK must be "testnet" or "mainnet"')
  }

  const mode = str(env, 'PAYMENTS_MODE', 'simulate')
  if (mode !== 'simulate' && mode !== 'live') {
    throw new Error('PAYMENTS_MODE must be "simulate" or "live"')
  }

  const registered = chainsForNetwork(network)
  const chainFilter = (str(env, 'PAYMENTS_CHAINS') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const chains: ChainConfig[] =
    chainFilter.length > 0 ? chainFilter.map((token) => resolveChainToken(token, network)) : registered

  if (chains.length === 0) throw new Error('No payment chains configured')

  const hub = settlementChain(network)
  if (!chains.some((chain) => chain.chainId === hub.chainId)) {
    throw new Error(`PAYMENTS_CHAINS must include the settlement chain ${hub.key} (${hub.chainId})`)
  }

  const factory = address(env, 'FACTORY_ADDRESS')
  const forwarderImpl = address(env, 'FORWARDER_IMPL_ADDRESS')
  const treasury = address(env, 'ARC_TREASURY_ADDRESS')

  const hubAddresses = new Map<number, `0x${string}`>()
  const globalHub = address(env, 'HUB_ADDRESS')
  for (const chain of chains) {
    const perChain = address(env, `HUB_ADDRESS_${chain.chainId}`)
    if (perChain) hubAddresses.set(chain.chainId, perChain)
    else if (globalHub) hubAddresses.set(chain.chainId, globalHub)
  }

  const port = num(env, 'PORT', 8787)
  const publicBaseUrl = (str(env, 'PUBLIC_BASE_URL', `http://localhost:${port}`) ?? '').replace(/\/$/, '')

  const operatorPrivateKey = str(env, 'OPERATOR_PRIVATE_KEY')
  const walletPrivateKey = str(env, 'WALLET_PRIVATE_KEY')
  if (walletPrivateKey && !/^0x[0-9a-fA-F]{64}$/.test(walletPrivateKey)) {
    throw new Error('WALLET_PRIVATE_KEY must be 0x followed by 64 hex characters')
  }
  if (mode === 'live') {
    if (!operatorPrivateKey || !/^0x[0-9a-fA-F]{64}$/.test(operatorPrivateKey)) {
      throw new Error('PAYMENTS_MODE=live requires OPERATOR_PRIVATE_KEY (0x + 64 hex chars)')
    }
    if (!treasury) throw new Error('PAYMENTS_MODE=live requires ARC_TREASURY_ADDRESS')
    if (!factory || !forwarderImpl) {
      throw new Error('PAYMENTS_MODE=live requires FACTORY_ADDRESS and FORWARDER_IMPL_ADDRESS (demo addresses are simulate-only)')
    }
    const missingHubs = chains.filter((chain) => !hubAddresses.has(chain.chainId)).map((chain) => chain.name)
    if (missingHubs.length > 0) {
      throw new Error(`PAYMENTS_MODE=live requires HUB_ADDRESS (or HUB_ADDRESS_<chainId>) for: ${missingHubs.join(', ')}`)
    }
  }

  const allowDemoPay = bool(env, 'ALLOW_DEMO_PAY', mode === 'simulate')
  if (mode === 'live' && allowDemoPay && !bool(env, 'ALLOW_DEMO_PAY_IN_LIVE', false)) {
    throw new Error('ALLOW_DEMO_PAY is not allowed in live mode unless ALLOW_DEMO_PAY_IN_LIVE=true')
  }

  const adminPassword = str(env, 'ADMIN_PASSWORD')
  if (adminPassword && adminPassword.length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters')
  }

  return {
    port,
    databaseUrl: str(env, 'DATABASE_URL', 'postgres://arcpay:arcpay@localhost:5432/arcpay')!,
    publicBaseUrl,
    network,
    mode: mode as 'simulate' | 'live',
    chains,
    hub,
    confirmations: num(env, 'CONFIRMATIONS', network === 'mainnet' ? 12 : 2),
    pollIntervalMs: num(env, 'WATCH_POLL_MS', 8_000),
    paymentGraceSeconds: num(env, 'PAYMENT_GRACE_SECONDS', 3_600),
    invoiceTtlSeconds: num(env, 'INVOICE_TTL_SECONDS', 3_600),
    minAmountMicro: num(env, 'MIN_AMOUNT_MICRO', 10_000),
    maxAmountMicro: num(env, 'MAX_AMOUNT_MICRO', 1_000_000_000_000),
    rateLimitPerMin: num(env, 'RATE_LIMIT_PER_MIN', 120),
    trustProxy: bool(env, 'TRUST_PROXY', false),
    allowDemoPay,
    factory,
    forwarderImpl,
    treasury,
    hubAddresses,
    operatorPrivateKey,
    walletPrivateKey,
    bootstrapSecretKey: str(env, 'SECRET_KEY'),
    bootstrapPublishableKey: str(env, 'PUBLISHABLE_KEY'),
    adminPassword,
    adminSessionSeconds: num(env, 'ADMIN_SESSION_SECONDS', 43_200),
    webhookUrl: str(env, 'WEBHOOK_URL'),
    webhookSecret: str(env, 'WEBHOOK_SECRET'),
    webhookAllowPrivate: bool(env, 'WEBHOOK_ALLOW_PRIVATE', false),
    addressMode: factory && forwarderImpl ? 'factory' : 'demo',
  }
}

export const config: GatewayConfig = loadConfig(process.env)
