# Live-mode testnet deployment runbook

Operational guide to take `arcusdc-wallet` from `PAYMENTS_MODE=simulate` to real
Arc testnet settlement: deploy the forwarder/hub contracts, configure the gateway,
run the read-only preflight, and verify a real USDC payment end to end.

> **Scope:** Arc **testnet** (chain id `5042002`, RPC `https://rpc.testnet.arc.io`,
> USDC ERC-20 `0x3600000000000000000000000000000000000000`). Mainnet uses the same
> steps with `PAYMENTS_NETWORK=mainnet` (chain id `5042`) and the production
> checklist at the end.

---

## 0. What changes in live mode

| | `simulate` | `live` |
| --- | --- | --- |
| Deposit detection | `POST /v1/dev/pay` | Watcher scans real USDC `Transfer` logs on Arc |
| Deposit address | well-formed but undeployable (`address_mode=demo`) | real CREATE2 clone (`address_mode=factory`) |
| Settlement | `sim:sweep:...` refs | `factory.sweep → hub.payout` to the treasury |
| Signing | never | `OPERATOR_PRIVATE_KEY` signs settlement; wallet sends use `WALLET_PRIVATE_KEY` or the operator key |
| Wallet UI | local ledger, simulate receive/send | on-chain treasury balance; send needs a key that controls the treasury |
| `/v1/dev/pay` | enabled | `404` unless `ALLOW_DEMO_PAY=true` and `ALLOW_DEMO_PAY_IN_LIVE=true` |
| Required env | none | factory, impl, hub, treasury, operator key, RPC |

In live mode the gateway **refuses to start** unless `FACTORY_ADDRESS`,
`FORWARDER_IMPL_ADDRESS`, and a hub address for every configured chain are set. There
is no silent demo fallback in live.

---

## 1. Arc USDC and gas (read this first)

Arc uses **USDC as the native gas token**:

- Native balance (`eth_getBalance`) is **18 decimals**.
- ERC-20 `balanceOf` / `transfer` at `0x3600000000000000000000000000000000000000` is **6 decimals**.
- Both views share one underlying balance. The ERC-20 interface truncates the last 12 native decimals.
- `maxFeePerGas` must be at least **20 gwei**. Transactions below that floor can be dropped.
- The operator needs USDC on Arc to sweep; there is no separate gas asset to fund.

The gateway reads these facts from `CHAINS.arc` in `server/chains.ts` (fee floor,
shared-balance flag, decimals) and applies them in RPC fee quotes, dispatcher
balance checks, and preflight.

The watcher indexes the **ERC-20** `Transfer` event (6-decimal `value`) on the USDC
contract. Arc also emits an 18-decimal system `Transfer`; matching the USDC emitter
avoids double-counting.

---

## 2. Prerequisites

### Tooling

| Tool | Version | Why |
| --- | --- | --- |
| [Bun](https://bun.sh) | ≥ 1.3 | runs the gateway and scripts |
| [Foundry](https://book.getfoundry.sh) | recent | `forge create`, `cast` |
| `jq` | any | parse `forge create --json` (optional) |
| Postgres | ≥ 14 | state (or use the compose `db`) |

```bash
forge --version && cast --version && bun --version
bun install                             # OpenZeppelin for the vendored contracts
bun run contracts:build                 # sanity: contracts compile
```

### Wallets and funds

| Role | Env | Needs | Notes |
| --- | --- | --- | --- |
| Deployer / admin | (deploy only) | USDC on Arc for gas | becomes hub `DEFAULT_ADMIN_ROLE` + `PAUSER_ROLE`; keep it cold after deploy |
| Operator (hot) | `OPERATOR_PRIVATE_KEY` | USDC on Arc | signs sweep/payout; gets `OPERATOR_ROLE`; gas is USDC |
| Treasury | `ARC_TREASURY_ADDRESS` | none (receiver) | USDC lands here; may be a cold EOA or multisig |
| Payer (test) | (local only) | testnet USDC | only to send the end-to-end test payment |

- Testnet USDC: [Circle faucet](https://faucet.circle.com).
- Use **distinct** deployer and operator keys. The deployer should not be the hot operator.

### RPC endpoints

Public RPCs are rate-limited and fine for a first run. Use a provider you control in production:

```bash
export RPC_5042002=https://rpc.testnet.arc.io
```

The gateway reads `RPC_URL_<chainId>`, `RPC_URL_ARC`, or `RPC_URL` (see `server/rpc.ts`).

---

## 3. Deploy the contracts (Arc)

Run from this repo's `contracts/` directory, which holds the vendored unistable sources:
`DepositForwarder.sol`, `DepositForwarderFactory.sol`, `UniStableHub.sol`,
`MockStableSwapAdapter.sol`.

### 3.1 Pick a deployer

```bash
export DEPLOYER_KEY=0x...          # dedicated, funded with Arc USDC
export ADMIN=0x...                 # == address of DEPLOYER_KEY
export OPERATOR=0x...              # hot operator EOA
export ARC_TREASURY=0x...
export RPC=https://rpc.testnet.arc.io

cast wallet address --private-key "$DEPLOYER_KEY"     # must equal $ADMIN
```

### 3.2 Constructor-argument files

`args/adapter.json`

```json
["0xADMIN", []]
```

`args/hub.json`

```json
["0xADMIN", "0xOPERATOR", [], "0xADAPTER"]
```

`args/factory.json`

```json
["0xHUB"]
```

The hub/adapter use `[]` on purpose; enable USDC afterwards.

### 3.3 Deploy — adapter, hub, factory — in order

```bash
cd contracts

ADAPTER=$(forge create MockStableSwapAdapter \
  --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" \
  --constructor-args-path args/adapter.json --json | jq -r .deployedTo)

HUB=$(forge create UniStableHub \
  --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" \
  --constructor-args-path args/hub.json --json | jq -r .deployedTo)

FACTORY=$(forge create DepositForwarderFactory \
  --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" \
  --constructor-args-path args/factory.json --json | jq -r .deployedTo)

IMPL=$(cast call "$FACTORY" "implementation()(address)" --rpc-url "$RPC")

echo "adapter=$ADAPTER hub=$HUB factory=$FACTORY impl=$IMPL"
```

If you later register another EVM chain, deploy the same contracts there and keep
`FACTORY_ADDRESS` / `FORWARDER_IMPL_ADDRESS` consistent if you want one deposit
address to be valid on every chain. See README “Adding another chain”.

### 3.4 Enable USDC on the hub (admin tx)

```bash
export HUB=0x...
export USDC=0x3600000000000000000000000000000000000000
cast send "$HUB" "setSupportedToken(address,bool)" "$USDC" true \
  --rpc-url "$RPC" --private-key "$DEPLOYER_KEY"
```

### 3.5 Verify role / pause / predict

```bash
ROLE=$(cast call "$HUB" "OPERATOR_ROLE()(bytes32)" --rpc-url "$RPC")
cast call "$HUB" "hasRole(bytes32,address)(bool)" "$ROLE" "$OPERATOR" --rpc-url "$RPC"   # true
cast call "$HUB" "paused()(bool)" --rpc-url "$RPC"                                        # false

SALT=$(cast keccak "arcpay:invoice:v1:inv_sample")
cast call "$FACTORY" "predict(bytes32)(address)" "$SALT" --rpc-url "$RPC"
```

The `predict` value must equal what the gateway reports as `deposit_address`
(checked by `verify:live`).

---

## 4. Configure the gateway (`arcusdc-wallet/.env`)

```dotenv
PAYMENTS_NETWORK=testnet
PAYMENTS_MODE=live
PUBLIC_BASE_URL=https://pay.example.com
PORT=8787

DATABASE_URL=postgres://arcpay:arcpay@localhost:5432/arcpay

PAYMENTS_CHAINS=arc
CONFIRMATIONS=2
WATCH_POLL_MS=8000

FACTORY_ADDRESS=0x...
FORWARDER_IMPL_ADDRESS=0x...
HUB_ADDRESS=0x...
ARC_TREASURY_ADDRESS=0x...

OPERATOR_PRIVATE_KEY=0x...

RPC_URL_5042002=https://rpc.testnet.arc.io

ADMIN_PASSWORD=replace_me_min_8_chars

WEBHOOK_URL=https://shop.example.com/arcpay/webhook
WEBHOOK_SECRET=whsec_replace_me

ALLOW_DEMO_PAY=false
INVOICE_TTL_SECONDS=3600
```

`DATABASE_URL` uses `db:5432` inside Docker Compose and `localhost:5432` outside.

---

## 5. Preflight (read-only)

```bash
bun run migrate
bun run verify:live
```

Expected output shape:

```
PASS  [config] PAYMENTS_MODE=live — live
PASS  [config] addressMode=factory (factory + impl set) — factory
PASS  [Arc Testnet 5042002] RPC chain id matches registry — 5042002
PASS  [Arc Testnet 5042002] USDC ERC-20 decimals match registry — 6
PASS  [Arc Testnet 5042002] factory has code — 0x...
PASS  [Arc Testnet 5042002] CREATE2 prediction matches gateway — 0x...
PASS  [Arc Testnet 5042002] hub supports USDC 0x3600... — true
PASS  [Arc Testnet 5042002] operator has native gas — 1.0 USDC
PASS  [Arc Testnet 5042002] maxFeePerGas clears chain fee floor — ...
PASS  [Arc Testnet 5042002] native gas balance matches ERC-20 USDC (shared balance) — ...
N/N checks passed
Preflight OK — safe to serve live traffic.
```

After you create a real invoice:

```bash
bun run verify:live inv_abc123
```

---

## 6. Start the gateway and confirm live startup

```bash
bun run start            # or: docker compose up --build -d
```

```
[arcpay] listening on :8787 network=testnet mode=live addressMode=factory chains=arc:5042002
```

```bash
curl -s localhost:8787/health
curl -s localhost:8787/v1/config | jq '{mode,addressMode,chains}'
```

> **Cursor warm-up:** on first run the watcher initialises the chain cursor at
> the current finalized head and does **not** replay history. Start the server,
> wait at least one `WATCH_POLL_MS` interval **before** sending a test deposit.

---

## 7. Real end-to-end test (Arc testnet)

### 7.1 Create an invoice

```bash
curl -s localhost:8787/v1/invoices \
  -H "Authorization: Bearer $SECRET_KEY" -H 'content-type: application/json' \
  -d '{"amount":"1.00","external_id":"live-test-1","description":"live e2e"}' | tee inv.json | jq

INV_ID=$(jq -r .invoice.id inv.json)
DEPOSIT=$(jq -r .invoice.deposit_address inv.json)
bun run verify:live "$INV_ID"
```

### 7.2 Send USDC to the deposit address on Arc

```bash
cast send 0x3600000000000000000000000000000000000000 \
  "transfer(address,uint256)" "$DEPOSIT" 1000000 \
  --rpc-url "$RPC" --private-key "$PAYER_KEY"
# 1000000 = 1.00 USDC (6 decimals)
```

The payer also needs USDC for gas.

### 7.3 Watch the lifecycle

```bash
curl -s "localhost:8787/v1/invoices/$INV_ID/payments" -H "Authorization: Bearer $SECRET_KEY" | jq
curl -s "localhost:8787/v1/invoices/$INV_ID" -H "Authorization: Bearer $SECRET_KEY" | jq .invoice.status
curl -s "localhost:8787/v1/webhooks/deliveries?limit=20" -H "Authorization: Bearer $SECRET_KEY" | jq
```

Expected event order:

```
payment.detected → payment.confirmed → invoice.paid
sweep.submitted → sweep.completed
```

### 7.4 Inspect the sweep transaction hashes

```sql
select id, invoice_id, source_chain_id, amount_micro, status, tx_hashes, error
from sweeps where invoice_id = 'inv_...' order by created_at desc;
```

`tx_hashes` order:

1. `factory.sweep(salt, usdc)`
2. `hub.payout(salt, usdc, treasury, amount)`

Open them on `explorer.testnet.arc.io` and confirm the treasury USDC balance rose
by the swept amount.

---

## 8. Operations and reconciliation

- **Sweeps in `submitted`** are not retried automatically. If `factory.sweep` landed
  but `hub.payout` did not, finish payout manually and mark the sweep completed.
- **Watcher scope**: only `open` invoices are scanned.
- **History**: chain cursors start at the current head on first run.
- **Gas**: keep the operator funded with USDC. A drained operator stalls sweeps.
- **Rate limit**: behind a reverse proxy set `TRUST_PROXY=true`.

### 8.1 Reconcile a stuck `submitted` sweep

```sql
select id, invoice_id, source_chain_id, tx_hashes from sweeps where status='submitted';
```

If the sweep tx succeeded, call `hub.payout` with the invoice salt, then:

```sql
update sweeps
set status='completed', tx_hashes = tx_hashes || '["<PAYOUT_TX>"]'::jsonb, updated_at=now()
where id='swp_...';

update payments set status='swept'
where invoice_id='inv_...' and chain_id=5042002 and status='confirmed';
```

---

## 9. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Startup: `PAYMENTS_MODE=live requires OPERATOR_PRIVATE_KEY` | key missing/malformed | set `0x` + 64 hex chars |
| Startup: `requires ARC_TREASURY_ADDRESS` | treasury unset | set it |
| Startup: `requires FACTORY_ADDRESS and FORWARDER_IMPL_ADDRESS` | live with demo addresses | set both |
| Startup: `requires HUB_ADDRESS ...` | hub unset | set `HUB_ADDRESS` |
| Preflight: `RPC chain id matches registry` FAIL | RPC points at the wrong network | use testnet vs mainnet RPC |
| Preflight: `native gas balance matches ERC-20 USDC` FAIL | RPC/token mismatch or unexpected truncation | confirm USDC address and decimals |
| Preflight: `maxFeePerGas clears chain fee floor` FAIL | fee quote below 20 gwei | the gateway floors writes; check RPC fee methods |
| Preflight: `operator has native gas` FAIL | operator unfunded | fund USDC on Arc |
| Payment never detected | sent before cursor warm-up, or not enough confirmations | wait; re-send after warm-up |
| `transaction underpriced` | `maxFeePerGas` below 20 gwei | the dispatcher clamps to the registry floor |
| Sweep stuck `submitted` | payout failed after sweep | §8.1 |
| `404 Demo payments are disabled` | expected in live | use real USDC |

---

## 10. Mainnet checklist (before flipping `PAYMENTS_NETWORK=mainnet`)

- [ ] External audit of the hub, forwarder, and factory.
- [ ] Replace the mock adapter with a no-op (USDC-only) or audited venue adapter.
- [ ] Set `CONFIRMATIONS` conservatively.
- [ ] Dedicated RPC; monitor head lag.
- [ ] Operator key in a KMS/HSM or tightly bounded hot wallet funded with USDC.
- [ ] Treasury as a multisig/cold address.
- [ ] Alert on `sweep.failed`, stuck `submitted`, low operator USDC, webhook failures.
- [ ] Back up Postgres and test restore.
- [ ] Rotate API keys and webhook secrets.

---

## Appendix A — live env reference

| Var | Required | Purpose |
| --- | --- | --- |
| `PAYMENTS_NETWORK` | yes | `testnet` or `mainnet` |
| `PAYMENTS_MODE` | yes | must be `live` |
| `PAYMENTS_CHAINS` | no | chain keys or ids (default: every registered chain, i.e. Arc) |
| `FACTORY_ADDRESS` | yes | forwarder factory |
| `FORWARDER_IMPL_ADDRESS` | yes | `factory.implementation()` |
| `HUB_ADDRESS` | yes | custody hub; optional `HUB_ADDRESS_<chainId>` override |
| `ARC_TREASURY_ADDRESS` | yes | USDC destination |
| `OPERATOR_PRIVATE_KEY` | yes | hot signer with `OPERATOR_ROLE` |
| `RPC_URL` / `RPC_URL_ARC` / `RPC_URL_<chainId>` | recommended | RPC override |
| `CONFIRMATIONS` | no | block depth before detection (default 2 testnet / 12 mainnet) |
| `WATCH_POLL_MS` | no | watcher tick interval |
| `INVOICE_TTL_SECONDS` | no | invoice lifetime |
| `ADMIN_PASSWORD` | for `/settings` | operator password (8+ chars) |
| `SECRET_KEY` / `PUBLISHABLE_KEY` | optional | bootstrap API keys |
| `WEBHOOK_URL` / `WEBHOOK_SECRET` | optional | bootstrap webhook endpoint |
| `WEBHOOK_ALLOW_PRIVATE` | no | allow private webhook targets (local dev only) |
| `TRUST_PROXY` | no | honor `X-Forwarded-For` |
| `ALLOW_DEMO_PAY` | no | keep `false` in live |

## Appendix B — contract methods used

```
factory.predict(bytes32) -> address
factory.sweep(bytes32 accountId, address token)
hub.payout(bytes32 accountId, address token, address to, uint256 amount)
```
