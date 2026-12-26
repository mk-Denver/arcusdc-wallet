import { describe, expect, test } from 'bun:test'
import { loadConfig } from '../server/config'

const LIVE_BASE = {
  PAYMENTS_MODE: 'live',
  OPERATOR_PRIVATE_KEY: '0x' + '11'.repeat(32),
  ARC_TREASURY_ADDRESS: '0x0000000000000000000000000000000000000001',
  FACTORY_ADDRESS: '0x0000000000000000000000000000000000000002',
  FORWARDER_IMPL_ADDRESS: '0x0000000000000000000000000000000000000003',
  HUB_ADDRESS: '0x0000000000000000000000000000000000000004',
}

describe('config', () => {
  test('defaults to Arc testnet simulate mode', () => {
    const cfg = loadConfig({})
    expect(cfg.network).toBe('testnet')
    expect(cfg.mode).toBe('simulate')
    expect(cfg.chains).toHaveLength(1)
    expect(cfg.chains[0]?.key).toBe('arc')
    expect(cfg.chains[0]?.chainId).toBe(5042002)
    expect(cfg.hub.chainId).toBe(5042002)
    expect(cfg.allowDemoPay).toBe(true)
    expect(cfg.addressMode).toBe('demo')
    expect(cfg.confirmations).toBe(2)
  })

  test('switches to Arc mainnet', () => {
    const cfg = loadConfig({ PAYMENTS_NETWORK: 'mainnet', PAYMENTS_MODE: 'simulate' })
    expect(cfg.network).toBe('mainnet')
    expect(cfg.chains[0]?.chainId).toBe(5042)
    expect(cfg.chains[0]?.rpc).toBe('https://rpc.mainnet.arc.io')
    expect(cfg.hub.chainId).toBe(5042)
    expect(cfg.confirmations).toBe(12)
  })

  test('accepts PAYMENTS_CHAINS as key or id', () => {
    expect(loadConfig({ PAYMENTS_CHAINS: 'arc' }).chains[0]?.key).toBe('arc')
    expect(loadConfig({ PAYMENTS_NETWORK: 'mainnet', PAYMENTS_CHAINS: '5042' }).chains[0]?.chainId).toBe(5042)
  })

  test('rejects unknown networks, modes, and chains', () => {
    expect(() => loadConfig({ PAYMENTS_NETWORK: 'devnet' })).toThrow()
    expect(() => loadConfig({ PAYMENTS_MODE: 'dry-run' })).toThrow()
    expect(() => loadConfig({ PAYMENTS_CHAINS: 'base' })).toThrow()
    expect(() => loadConfig({ PAYMENTS_CHAINS: '8453' })).toThrow()
  })

  test('live mode requires operator, treasury, factory, and hub', () => {
    expect(() => loadConfig({ PAYMENTS_MODE: 'live' })).toThrow(/OPERATOR_PRIVATE_KEY/)
    const cfg = loadConfig({ ...LIVE_BASE, PAYMENTS_NETWORK: 'testnet' })
    expect(cfg.mode).toBe('live')
    expect(cfg.addressMode).toBe('factory')
    expect(cfg.allowDemoPay).toBe(false)
    expect(cfg.hubAddresses.get(5042002)).toBe('0x0000000000000000000000000000000000000004')
  })

  test('live mainnet binds the hub to chain 5042', () => {
    const cfg = loadConfig({ ...LIVE_BASE, PAYMENTS_NETWORK: 'mainnet' })
    expect(cfg.hub.chainId).toBe(5042)
    expect(cfg.hubAddresses.get(5042)).toBeDefined()
  })
})
