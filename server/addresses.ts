/**
 * Deterministic per-invoice deposit addresses.
 *
 * A deposit address is the CREATE2 address of an EIP-1167 clone of the
 * DepositForwarder implementation, deployed by the factory with the invoice's
 * bytes32 salt. Payer sends USDC to it on any chain; the operator later calls
 * `factory.sweep(salt, token)` to consolidate.
 *
 * The same address can appear on another EVM chain later if the factory and
 * implementation are deployed at the same addresses there. Today only Arc is
 * registered, so payers send USDC on the active Arc network.
 */

import { getAddress, getCreate2Address, keccak256, toBytes, type Hex } from 'viem'
import { config } from './config'

const CLONE_PREFIX = '3d602d80600a3d3981f3363d3d373d3d3d363d73'
const CLONE_SUFFIX = '5af43d82803e903d91602b57fd5bf3'

function cloneInitCodeHash(implementation: `0x${string}`): Hex {
  const impl = implementation.slice(2).toLowerCase()
  return keccak256(`0x${CLONE_PREFIX}${impl}${CLONE_SUFFIX}`)
}

/** On-chain accountId == CREATE2 salt == keccak256(namespaced invoice id). */
export function invoiceSalt(invoiceId: string): Hex {
  return keccak256(toBytes(`arcpay:invoice:v1:${invoiceId}`))
}

export function predictDepositAddress(salt: Hex): { address: `0x${string}`; mode: 'factory' | 'demo' } {
  if (config.factory && config.forwarderImpl) {
    const address = getCreate2Address({
      from: config.factory,
      salt,
      bytecodeHash: cloneInitCodeHash(config.forwarderImpl),
    })
    return { address: getAddress(address), mode: 'factory' }
  }
  // Demo: a well-formed but undeployable address. Never accept real funds here.
  const address = getAddress(`0x${keccak256(toBytes(`arcpay:demo:${salt}`)).slice(26)}`)
  return { address, mode: 'demo' }
}
