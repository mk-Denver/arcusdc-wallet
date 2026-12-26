import { describe, expect, test } from 'bun:test'
import {
  CHAINS,
  chainsForNetwork,
  getChainById,
  getChainByKey,
  registeredChainKeys,
  resolveChain,
  resolveChainToken,
  settlementChain,
} from '../server/chains'

describe('chain registry', () => {
  test('registers only Arc', () => {
    expect(registeredChainKeys()).toEqual(['arc'])
    expect(Object.keys(CHAINS)).toEqual(['arc'])
  })

  test('resolves Arc testnet', () => {
    const chain = resolveChain('arc', 'testnet')
    expect(chain.chainId).toBe(5042002)
    expect(chain.rpc).toBe('https://rpc.testnet.arc.io')
    expect(chain.usdc).toBe('0x3600000000000000000000000000000000000000')
    expect(chain.usdcDecimals).toBe(6)
    expect(chain.nativeGas.sharedWithPaymentToken).toBe(true)
    expect(chain.nativeGas.decimals).toBe(18)
    expect(chain.nativeGas.minFeePerGasWei).toBe(20_000_000_000n)
    expect(chain.nativeTransferEmitter).toBe('0xffffFFFfFFffffffffffffffFfFFFfffFFFfFFfE')
    expect(chainsForNetwork('testnet')).toHaveLength(1)
  })

  test('resolves Arc mainnet', () => {
    const chain = resolveChain('arc', 'mainnet')
    expect(chain.chainId).toBe(5042)
    expect(chain.rpc).toBe('https://rpc.mainnet.arc.io')
    expect(chain.usdc).toBe('0x3600000000000000000000000000000000000000')
    expect(settlementChain('mainnet').key).toBe('arc')
  })

  test('looks up by id and key', () => {
    expect(getChainById(5042002)?.network).toBe('testnet')
    expect(getChainById(5042)?.network).toBe('mainnet')
    expect(getChainById(1)).toBeUndefined()
    expect(getChainByKey('arc', 'testnet')?.chainId).toBe(5042002)
    expect(getChainByKey('base', 'testnet')).toBeUndefined()
  })

  test('PAYMENTS_CHAINS tokens accept key or id for the active network', () => {
    expect(resolveChainToken('arc', 'testnet').chainId).toBe(5042002)
    expect(resolveChainToken('5042002', 'testnet').key).toBe('arc')
    expect(resolveChainToken('5042', 'mainnet').chainId).toBe(5042)
    expect(() => resolveChainToken('8453', 'mainnet')).toThrow()
    expect(() => resolveChainToken('5042', 'testnet')).toThrow()
  })
})
