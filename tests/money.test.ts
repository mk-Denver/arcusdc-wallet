import { describe, expect, test } from 'bun:test'
import { ceilBps, formatUsdc, parseUsdc, toMicro } from '../server/money'

describe('money', () => {
  test('parses decimal USDC into micro units', () => {
    expect(parseUsdc('25.00')).toBe(25_000_000n)
    expect(parseUsdc('1')).toBe(1_000_000n)
    expect(parseUsdc('0.000001')).toBe(1n)
    expect(parseUsdc('12.5')).toBe(12_500_000n)
    expect(parseUsdc(3)).toBe(3_000_000n)
  })

  test('rejects invalid amounts', () => {
    expect(() => parseUsdc('1.1234567')).toThrow()
    expect(() => parseUsdc('-1')).toThrow()
    expect(() => parseUsdc('abc')).toThrow()
    expect(() => parseUsdc('')).toThrow()
  })

  test('formats micro units back to trimmed decimals', () => {
    expect(formatUsdc(25_000_000n)).toBe('25')
    expect(formatUsdc(1n)).toBe('0.000001')
    expect(formatUsdc(1_500_000n)).toBe('1.5')
    expect(formatUsdc(0n)).toBe('0')
  })

  test('ceilBps rounds up', () => {
    expect(ceilBps(1_000_000n, 0n)).toBe(0n)
    expect(ceilBps(1_000_000n, 5n)).toBe(500n)
    expect(ceilBps(1n, 1n)).toBe(1n)
  })

  test('toMicro accepts db strings', () => {
    expect(toMicro('25000000')).toBe(25_000_000n)
    expect(toMicro('')).toBe(0n)
    expect(toMicro(null)).toBe(0n)
  })
})
