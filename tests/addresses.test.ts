import { describe, expect, test } from 'bun:test'
import { invoiceSalt, predictDepositAddress } from '../server/addresses'

describe('deposit addresses', () => {
  test('invoice salt is deterministic and bytes32', () => {
    const a = invoiceSalt('inv_abc123')
    const b = invoiceSalt('inv_abc123')
    expect(a).toBe(b)
    expect(a.startsWith('0x')).toBe(true)
    expect(a.length).toBe(66)
    expect(invoiceSalt('inv_other')).not.toBe(a)
  })

  test('demo deposit address is well-formed and deterministic', () => {
    // addressMode depends on process env; default test env is simulate/demo.
    const salt = invoiceSalt('inv_demo')
    const first = predictDepositAddress(salt)
    const second = predictDepositAddress(salt)
    expect(first.mode).toBe('demo')
    expect(first.address).toBe(second.address)
    expect(/^0x[0-9a-fA-F]{40}$/.test(first.address)).toBe(true)
  })
})
