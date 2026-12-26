import { describe, expect, test } from 'bun:test'
import { resolveChain } from '../server/chains'
import {
  clampMaxFeePerGas,
  clampPriorityFeePerGas,
  formatNativeGas,
  hasNativeGasFor,
  maxFeeNativeWei,
  nativeToTokenScale,
  nativeWeiToPaymentMicro,
  paymentMicroToNativeWei,
} from '../server/gas'

const arc = resolveChain('arc', 'testnet')

describe('Arc gas and shared USDC balance', () => {
  test('native 18-decimal USDC scales to 6-decimal payment micro units', () => {
    expect(nativeToTokenScale(arc)).toBe(10n ** 12n)
    // 1 USDC native = 1e18; ERC-20 / invoice micro = 1e6
    expect(nativeWeiToPaymentMicro(arc, 10n ** 18n)).toBe(1_000_000n)
    expect(paymentMicroToNativeWei(arc, 1_000_000n)).toBe(10n ** 18n)
    // Sub-micro native dust truncates in the ERC-20 view
    expect(nativeWeiToPaymentMicro(arc, 10n ** 12n - 1n)).toBe(0n)
  })

  test('floors maxFeePerGas at 20 gwei', () => {
    expect(clampMaxFeePerGas(arc, 1n)).toBe(20_000_000_000n)
    expect(clampMaxFeePerGas(arc, null)).toBe(20_000_000_000n)
    expect(clampMaxFeePerGas(arc, 30_000_000_000n)).toBe(30_000_000_000n)
  })

  test('defaults a missing priority fee from chain metadata', () => {
    expect(clampPriorityFeePerGas(arc, null)).toBe(arc.nativeGas.defaultPriorityFeePerGasWei)
    expect(clampPriorityFeePerGas(arc, 2_000_000_000n)).toBe(2_000_000_000n)
  })

  test('caps priority fee at maxFeePerGas', () => {
    expect(clampPriorityFeePerGas(arc, 50_000_000_000n, 20_000_000_000n)).toBe(20_000_000_000n)
    expect(clampPriorityFeePerGas(arc, 1_000_000_000n, 20_000_000_000n)).toBe(1_000_000_000n)
    expect(clampPriorityFeePerGas(arc, null, 500_000_000n)).toBe(500_000_000n)
  })

  test('operator gas checks use native USDC wei', () => {
    const fee = clampMaxFeePerGas(arc, 20_000_000_000n)
    const gasLimit = 21_000n
    const needed = maxFeeNativeWei(gasLimit, fee)
    expect(hasNativeGasFor(arc, needed, gasLimit, fee)).toBe(true)
    expect(hasNativeGasFor(arc, needed - 1n, gasLimit, fee)).toBe(false)
    expect(formatNativeGas(arc, 10n ** 18n)).toBe('1 USDC')
  })
})
