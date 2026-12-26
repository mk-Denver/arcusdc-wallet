/**
 * Live-mode preflight: read-only checks that the deployed contracts match the
 * gateway configuration on every configured chain. Run before serving traffic.
 *
 *   bun run verify:live              # config + on-chain checks
 *   bun run verify:live inv_abc123   # also compare an invoice's deposit address
 *
 * Exits non-zero if any check fails. Never signs or sends a transaction.
 *
 * Gas checks use the chain registry: on Arc the operator's native balance is
 * USDC (18 decimals) shared with the ERC-20 interface, and maxFeePerGas must
 * clear the chain's fee floor.
 */

import { getAddress } from 'viem'
import { config } from './config'
import { invoiceSalt, predictDepositAddress } from './addresses'
import {
  estimateFees,
  factoryAbi,
  getNativeBalance,
  getPublicClient,
  getUsdcBalance,
  hubAbi,
  operatorAddress,
  readUsdcDecimals,
} from './rpc'
import { formatNativeGas, nativeWeiToPaymentMicro } from './gas'
import { formatUsdc } from './money'
import { mustGetInvoice } from './invoices'

interface Result {
  ok: boolean
  scope: string
  check: string
  detail?: string
}

const results: Result[] = []

function record(ok: boolean, scope: string, check: string, detail?: string): void {
  results.push({ ok, scope, check, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${scope}] ${check}${detail ? ` — ${detail}` : ''}`)
}

function hasCode(code: `0x${string}` | undefined): boolean {
  return Boolean(code) && code !== '0x'
}

async function main(): Promise<void> {
  const factory = config.factory
  const impl = config.forwarderImpl
  const treasury = config.treasury

  record(config.mode === 'live', 'config', 'PAYMENTS_MODE=live', config.mode)
  record(config.addressMode === 'factory', 'config', 'addressMode=factory (factory + impl set)', config.addressMode)
  record(Boolean(treasury), 'config', 'ARC_TREASURY_ADDRESS set', treasury ?? '(missing)')
  record(Boolean(factory), 'config', 'FACTORY_ADDRESS set', factory ?? '(missing)')
  record(Boolean(impl), 'config', 'FORWARDER_IMPL_ADDRESS set', impl ?? '(missing)')
  record(config.chains.length > 0, 'config', 'at least one chain configured', String(config.chains.length))

  if (config.mode !== 'live' || !factory || !impl || !treasury) {
    summarize()
    process.exitCode = 1
    return
  }

  const operator = operatorAddress()
  const sampleSalt = invoiceSalt('preflight-sample')
  const predicted = predictDepositAddress(sampleSalt).address
  console.log(`\noperator=${operator}\nfactory=${factory}\nimplementation=${impl}\ntreasury=${treasury}\n`)

  const invoiceId = process.argv[2]
  let invoice: { id: string; deposit_address: string } | null = null
  if (invoiceId) {
    try {
      const row = await mustGetInvoice(invoiceId)
      invoice = { id: row.id, deposit_address: row.deposit_address }
    } catch (error) {
      record(false, 'invoice', `load ${invoiceId}`, error instanceof Error ? error.message : String(error))
    }
  }

  for (const chain of config.chains) {
    const scope = `${chain.name} ${chain.chainId}`
    const hub = config.hubAddresses.get(chain.chainId)
    try {
      const client = getPublicClient(chain)
      const rpcChainId = await client.getChainId()
      record(rpcChainId === chain.chainId, scope, 'RPC chain id matches registry', String(rpcChainId))

      const usdcDecimals = await readUsdcDecimals(chain)
      record(usdcDecimals === chain.usdcDecimals, scope, 'USDC ERC-20 decimals match registry', String(usdcDecimals))

      const [factoryCode, implCode, hubCode] = await Promise.all([
        client.getBytecode({ address: factory }),
        client.getBytecode({ address: impl }),
        hub ? client.getBytecode({ address: hub }) : Promise.resolve(undefined),
      ])

      const factoryOk = hasCode(factoryCode)
      const implOk = hasCode(implCode)
      const hubOk = hasCode(hubCode)
      record(factoryOk, scope, 'factory has code', factory)
      record(implOk, scope, 'forwarder implementation has code', impl)
      record(hubOk, scope, 'hub has code', hub ?? '(HUB_ADDRESS not set for this chain)')
      if (!hub || !factoryOk || !implOk || !hubOk) continue

      const onchainImpl = await client.readContract({
        address: factory,
        abi: factoryAbi,
        functionName: 'implementation',
      })
      record(
        getAddress(onchainImpl) === getAddress(impl),
        scope,
        'factory.implementation() matches FORWARDER_IMPL_ADDRESS',
        onchainImpl,
      )

      const onchainPredict = await client.readContract({
        address: factory,
        abi: factoryAbi,
        functionName: 'predict',
        args: [sampleSalt],
      })
      record(
        getAddress(onchainPredict) === predicted,
        scope,
        'CREATE2 prediction matches gateway',
        onchainPredict,
      )

      const supported = await client.readContract({
        address: hub,
        abi: hubAbi,
        functionName: 'supportedToken',
        args: [chain.usdc],
      })
      record(supported, scope, `hub supports USDC ${chain.usdc}`)

      const role = await client.readContract({ address: hub, abi: hubAbi, functionName: 'OPERATOR_ROLE' })
      const hasRole = await client.readContract({
        address: hub,
        abi: hubAbi,
        functionName: 'hasRole',
        args: [role, operator],
      })
      record(hasRole, scope, 'hub grants OPERATOR_ROLE to operator', operator)

      const paused = await client.readContract({ address: hub, abi: hubAbi, functionName: 'paused' })
      record(!paused, scope, 'hub is not paused')

      const nativeBalance = await getNativeBalance(chain, operator)
      record(nativeBalance > 0n, scope, 'operator has native gas', formatNativeGas(chain, nativeBalance))

      const fees = await estimateFees(chain)
      record(
        fees.maxFeePerGas >= chain.nativeGas.minFeePerGasWei,
        scope,
        'maxFeePerGas clears chain fee floor',
        `${fees.maxFeePerGas.toString()} wei (floor ${chain.nativeGas.minFeePerGasWei.toString()})`,
      )

      if (chain.nativeGas.sharedWithPaymentToken) {
        const erc20 = await getUsdcBalance(chain, operator)
        const fromNative = nativeWeiToPaymentMicro(chain, nativeBalance)
        record(
          erc20 === fromNative,
          scope,
          'native gas balance matches ERC-20 USDC (shared balance)',
          `erc20=${formatUsdc(erc20)} native_as_usdc=${formatUsdc(fromNative)}`,
        )
      }

      if (invoice) {
        const salt = invoiceSalt(invoice.id)
        const onchain = await client.readContract({
          address: factory,
          abi: factoryAbi,
          functionName: 'predict',
          args: [salt],
        })
        record(
          getAddress(onchain) === getAddress(invoice.deposit_address),
          scope,
          `invoice ${invoice.id} deposit address matches on-chain predict`,
          onchain,
        )
      }
    } catch (error) {
      record(false, scope, 'chain checks', error instanceof Error ? error.message : String(error))
    }
  }

  summarize()
  process.exitCode = results.every((result) => result.ok) ? 0 : 1
}

function summarize(): void {
  const failed = results.filter((result) => !result.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length === 0) {
    console.log('Preflight OK — safe to serve live traffic.')
    return
  }
  console.log('Failed checks:')
  for (const result of failed) {
    console.log(`  - [${result.scope}] ${result.check}${result.detail ? ` — ${result.detail}` : ''}`)
  }
}

await main()
