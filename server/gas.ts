/**
 * Gas and token helpers driven by chain registry metadata.
 *
 * Arc-specific facts (20 gwei floor, 18-decimal native USDC vs 6-decimal ERC-20)
 * live on `CHAINS.arc.nativeGas` / `usdcDecimals`. Callers should use these
 * helpers instead of scattering those numbers through watcher, dispatcher, or API code.
 */

import { formatUnits } from 'viem'
import type { ChainConfig } from './chains'

/** 10^(nativeDecimals - tokenDecimals) when the two interfaces share a balance. */
export function nativeToTokenScale(chain: ChainConfig): bigint {
  const delta = chain.nativeGas.decimals - chain.usdcDecimals
  if (delta < 0) throw new Error(`Chain ${chain.key} native decimals are below USDC decimals`)
  return 10n ** BigInt(delta)
}

/**
 * Convert a native balance (eth_getBalance) into payment-token micro units.
 * On Arc this truncates the last 12 native decimal places, matching ERC-20 balanceOf.
 */
export function nativeWeiToPaymentMicro(chain: ChainConfig, nativeWei: bigint): bigint {
  if (!chain.nativeGas.sharedWithPaymentToken) {
    throw new Error(`Chain ${chain.key} native gas is not the payment token`)
  }
  return nativeWei / nativeToTokenScale(chain)
}

/** Convert payment-token micro units into native wei (Arc: micro * 10^12). */
export function paymentMicroToNativeWei(chain: ChainConfig, micro: bigint): bigint {
  if (!chain.nativeGas.sharedWithPaymentToken) {
    throw new Error(`Chain ${chain.key} native gas is not the payment token`)
  }
  return micro * nativeToTokenScale(chain)
}

/** Apply the chain's maxFeePerGas floor (Arc: 20 gwei). */
export function clampMaxFeePerGas(chain: ChainConfig, suggested: bigint | null | undefined): bigint {
  const floor = chain.nativeGas.minFeePerGasWei
  if (suggested === null || suggested === undefined || suggested < floor) return floor
  return suggested
}

export function clampPriorityFeePerGas(
  chain: ChainConfig,
  suggested: bigint | null | undefined,
  maxFeePerGas?: bigint,
): bigint {
  const fallback = chain.nativeGas.defaultPriorityFeePerGasWei
  let priority = suggested === null || suggested === undefined || suggested <= 0n ? fallback : suggested
  if (maxFeePerGas !== undefined && priority > maxFeePerGas) priority = maxFeePerGas
  return priority
}

/** Add a 20% safety margin to an estimated gas limit. */
export function withGasMargin(estimate: bigint, marginBps = 2_000n): bigint {
  if (estimate <= 0n) return 21_000n
  return (estimate * (10_000n + marginBps) + 9_999n) / 10_000n
}

/** Worst-case fee in native wei: gasLimit * maxFeePerGas. */
export function maxFeeNativeWei(gasLimit: bigint, maxFeePerGas: bigint): bigint {
  return gasLimit * maxFeePerGas
}

/** Human-readable native gas amount (USDC on Arc, ETH on a future ETH-gas chain). */
export function formatNativeGas(chain: ChainConfig, nativeWei: bigint): string {
  return `${formatUnits(nativeWei, chain.nativeGas.decimals)} ${chain.nativeGas.symbol}`
}

/**
 * True when the operator's native balance can cover `gasLimit` at `maxFeePerGas`.
 * On Arc this USDC is the same balance as the ERC-20 payment token.
 */
export function hasNativeGasFor(chain: ChainConfig, nativeBalance: bigint, gasLimit: bigint, maxFeePerGas: bigint): boolean {
  return nativeBalance >= maxFeeNativeWei(gasLimit, clampMaxFeePerGas(chain, maxFeePerGas))
}
