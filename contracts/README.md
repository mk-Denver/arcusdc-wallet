# Settlement contracts

These Solidity sources are vendored from [mk-Denver/unistable](https://github.com/mk-Denver/unistable)
at commit `8dc60cf6f49518b2f819ccdd90d77e440bb45524`.

The wallet uses them for live invoice settlement on Arc:

- `DepositForwarderFactory.predict` / `sweep`
- `DepositForwarder` EIP-1167 clones
- `UniStableHub.depositFor` / `payout`
- `MockStableSwapAdapter` for testnet only

## Build and test

```bash
bun install
bun run contracts:build
bun run contracts:test
```

Requires [Foundry](https://book.getfoundry.sh). OpenZeppelin is installed from the repo root
`package.json`. `forge-std` is vendored in `contracts/lib/forge-std`.

## Deploy on Arc

From `contracts/`, with a funded deployer key:

```bash
export RPC=https://rpc.testnet.arc.io   # or https://rpc.mainnet.arc.io
forge create MockStableSwapAdapter --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --constructor-args "$ADMIN" "[]"
forge create UniStableHub --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --constructor-args "$ADMIN" "$OPERATOR" "[]" "$ADAPTER"
forge create DepositForwarderFactory --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --constructor-args "$HUB"
cast call "$FACTORY" "implementation()(address)" --rpc-url "$RPC"
cast send "$HUB" "setSupportedToken(address,bool)" 0x3600000000000000000000000000000000000000 true --rpc-url "$RPC" --private-key "$DEPLOYER_KEY"
```

Then set `FACTORY_ADDRESS`, `FORWARDER_IMPL_ADDRESS`, `HUB_ADDRESS`, and the operator/treasury
values in the wallet `.env`. See [`docs/LIVE-TESTNET-RUNBOOK.md`](../docs/LIVE-TESTNET-RUNBOOK.md).

These contracts are not audited for mainnet use.
