/**
 * Runtime configuration, read once from the environment.
 *
 * Two independent switches:
 *   PAYMENTS_NETWORK = testnet | mainnet   (which chains exist)
 *   PAYMENTS_MODE    = simulate | live     (simulate never signs; live uses OPERATOR_PRIVATE_KEY)
 *
 * Nothing here is a secret default. Keys, the operator private key and webhook
 * secrets only ever come from the environment.
 */

import { isAddress } from 'viem'
import { chainByNetwork, getChainById, hubChain, type ChainDef, type NetworkKind } from './chains'

const env = process.env

function str(name: string, fallback?: string): string | undefined {
  const value = env[name]
  if (value === undefined || value === '') return fallback
  return value
}

function num(name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`)
  return value
}

function bool(name: string, fallback: boolean): boolean {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  return raw === 'true' || raw === '1'
}

function address(name: string): `0x${string}` | undefined {
  const raw = env[name]
  if (!raw) return undefined
  if (!isAddress(raw, { strict: false })) throw new Error(`${name} is not a valid EVM address`)
  return raw as `0x${string}`
}

const network = (str('PAYMENTS_NETWORK', 'testnet') as NetworkKind)
if (network !== 'testnet' && network !== 'mainnet') {
  throw new Error('PAYMENTS_NETWORK must be "testnet" or "mainnet"')
}

const mode = str('PAYMENTS_MODE', 'simulate')
if (mode !== 'simulate' && mode !== 'live') {
  throw new Error('PAYMENTS_MODE must be "simulate" or "live"')
}

const allForNetwork = chainByNetwork(network)
const chainFilter = (str('PAYMENTS_CHAINS') ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => Number(s))

const chains: ChainDef[] =
  chainFilter.length > 0
    ? chainFilter.map((id) => {
        const chain = getChainById(id)
        if (!chain) throw new Error(`PAYMENTS_CHAINS references unknown chain id ${id}`)
        if (chain.network !== network) throw new Error(`Chain ${id} (${chain.name}) is not a ${network} chain`)
        return chain
      })
    : allForNetwork

const hub = hubChain(network)

const factory = address('FACTORY_ADDRESS')
const forwarderImpl = address('FORWARDER_IMPL_ADDRESS')
const treasury = address('ARC_TREASURY_ADDRESS')

const hubAddresses = new Map<number, `0x${string}`>()
const globalHub = address('HUB_ADDRESS')
for (const chain of chains) {
  const perChain = address(`HUB_ADDRESS_${chain.chainId}`)
  if (perChain) hubAddresses.set(chain.chainId, perChain)
  else if (globalHub) hubAddresses.set(chain.chainId, globalHub)
}

const port = num('PORT', 8787)
const publicBaseUrl = (str('PUBLIC_BASE_URL', `http://localhost:${port}`) ?? '').replace(/\/$/, '')

const operatorPrivateKey = str('OPERATOR_PRIVATE_KEY')
if (mode === 'live') {
  if (!operatorPrivateKey || !/^0x[0-9a-fA-F]{64}$/.test(operatorPrivateKey)) {
    throw new Error('PAYMENTS_MODE=live requires OPERATOR_PRIVATE_KEY (0x + 64 hex chars)')
  }
  if (!treasury) throw new Error('PAYMENTS_MODE=live requires ARC_TREASURY_ADDRESS')
  // Live mode must never silently fall back to demo addresses / simulated settlement.
  if (!factory || !forwarderImpl) {
    throw new Error('PAYMENTS_MODE=live requires FACTORY_ADDRESS and FORWARDER_IMPL_ADDRESS (demo addresses are simulate-only)')
  }
  const missingHubs = chains.filter((chain) => !hubAddresses.has(chain.chainId)).map((chain) => chain.name)
  if (missingHubs.length > 0) {
    throw new Error(`PAYMENTS_MODE=live requires HUB_ADDRESS (or HUB_ADDRESS_<chainId>) for: ${missingHubs.join(', ')}`)
  }
}

const allowDemoPay = bool('ALLOW_DEMO_PAY', mode === 'simulate')
if (mode === 'live' && allowDemoPay && !bool('ALLOW_DEMO_PAY_IN_LIVE', false)) {
  throw new Error('ALLOW_DEMO_PAY is not allowed in live mode unless ALLOW_DEMO_PAY_IN_LIVE=true')
}

const adminPassword = str('ADMIN_PASSWORD')
if (adminPassword && adminPassword.length < 8) {
  throw new Error('ADMIN_PASSWORD must be at least 8 characters')
}

export const config = {
  port,
  databaseUrl: str('DATABASE_URL', 'postgres://arcpay:arcpay@localhost:5432/arcpay')!,
  publicBaseUrl,
  network,
  mode: mode as 'simulate' | 'live',
  chains,
  hub,
  confirmations: num('CONFIRMATIONS', network === 'mainnet' ? 12 : 2),
  pollIntervalMs: num('WATCH_POLL_MS', 8_000),
  invoiceTtlSeconds: num('INVOICE_TTL_SECONDS', 3_600),
  minAmountMicro: num('MIN_AMOUNT_MICRO', 10_000), // 0.01 USDC
  maxAmountMicro: num('MAX_AMOUNT_MICRO', 1_000_000_000_000), // 1,000,000 USDC
  rateLimitPerMin: num('RATE_LIMIT_PER_MIN', 120),
  /** Trust `X-Forwarded-For` for client IPs only behind a proxy that overwrites it. */
  trustProxy: bool('TRUST_PROXY', false),
  /** Demo payments allowed only in simulate mode unless explicitly forced. */
  allowDemoPay,
  factory,
  forwarderImpl,
  treasury,
  hubAddresses,
  operatorPrivateKey,
  bootstrapSecretKey: str('SECRET_KEY'),
  bootstrapPublishableKey: str('PUBLISHABLE_KEY'),
  /** Password for the hosted wallet settings page. Unset disables /settings. */
  adminPassword,
  adminSessionSeconds: num('ADMIN_SESSION_SECONDS', 43_200),
  webhookUrl: str('WEBHOOK_URL'),
  webhookSecret: str('WEBHOOK_SECRET'),
  /** Allow webhook targets on private/link-local addresses (local development only). */
  webhookAllowPrivate: bool('WEBHOOK_ALLOW_PRIVATE', false),
  /** Create2 derivation is only trustworthy when the factory + impl are configured. */
  addressMode: factory && forwarderImpl ? ('factory' as const) : ('demo' as const),
} as const

export type GatewayConfig = typeof config
