# Live-mode testnet deployment runbook

Operational guide to take `arcusdc-wallet` from `PAYMENTS_MODE=simulate` to real
testnet settlement: deploy the forwarder/hub contracts, configure the gateway,
run the read-only preflight, and verify a real USDC payment end to end.

> **Scope:** Arc **testnet** (chain id `5042002`, CCTP domain `26`) plus any of
> Ethereum Sepolia, Base Sepolia, Arbitrum Sepolia, OP Sepolia, Polygon Amoy,
> Avalanche Fuji. **Testnet only** — mainnet uses the same steps with the
> production checklist at the end.

---

## 0. What changes in live mode

| | `simulate` | `live` |
| --- | --- | --- |
| Deposit detection | `POST /v1/dev/pay` | Watcher scans real USDC `Transfer` logs |
| Deposit address | well-formed but undeployable (`address_mode=demo`) | real CREATE2 clone (`address_mode=factory`) |
| Settlement | `sim:...` refs | `factory.sweep → hub.payout → CCTP v2 → mint to Arc treasury` |
| Signing | never | `OPERATOR_PRIVATE_KEY` signs every tx |
| `/v1/dev/pay` | enabled | `404` unless `ALLOW_DEMO_PAY=true` and `ALLOW_DEMO_PAY_IN_LIVE=true` |
| Required env | none | factory, impl, hub, treasury, operator key, RPCs |

In live mode the gateway **refuses to start** unless `FACTORY_ADDRESS`,
`FORWARDER_IMPL_ADDRESS`, and a hub address for every configured chain are set. There
is no silent demo fallback in live.

---

## 1. The address invariant (read this first)

`FACTORY_ADDRESS` and `FORWARDER_IMPL_ADDRESS` are **global** in `server/config.ts`,
not per chain, and `predictDepositAddress()` uses them to derive the one deposit
address shown for every chain. Therefore, for the same invoice address to be
correct on every chain:

1. The **factory** must be at the **same address on every chain**.
2. The factory's **implementation** must be at the **same address on every chain**
   (it is deployed inside the factory constructor, so this follows from 1).
3. The factory binds the **hub address in its constructor bytecode**, so the
   **hub must also be at the same address on every chain**.

Because the hub constructor embeds `supportedTokens` and USDC addresses differ per
chain, do **not** pass per-chain USDC into the constructor. Instead:

- Deploy the adapter and hub with an **empty token list** (`[]`), so their creation
  bytecode is identical on every chain.
- Enable the chain's USDC afterwards with `hub.setSupportedToken(usdc, true)`.

The adapter is unused for pure-USDC settlement (only `route()` calls it), so an
empty mock adapter is fine on testnet.

> Consequence: do **not** use per-chain `HUB_ADDRESS_<chainId>` overrides for a
> single gateway. A different hub per chain changes the factory bytecode and
> breaks the single global `FACTORY_ADDRESS`. Use one `HUB_ADDRESS` for all chains.

### Two ways to get identical addresses

- **Recommended (simplest): nonce-aligned deploys.** Use a fresh dedicated
  deployer EOA. On every chain its first three transactions deploy
  `Adapter`, `Hub`, `Factory` in that order. Same sender + same nonce = same
  address on every EVM chain.
- **Alternative: `Create2Factory`.** Deploy the upstream `Create2Factory` at the
  same address (e.g. as the deployer's first transaction on each chain), then
  deploy each contract through it with identical salts and identical creation
  bytecode. Use this if you cannot guarantee nonce alignment.

This runbook uses the nonce-aligned method. The `MockStableSwapAdapter` is
testnet-only; on mainnet deploy a no-op adapter (the gateway never routes) or a
real venue adapter.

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
cd ../unistable && bun install          # OpenZeppelin + forge-std deps
forge build                             # sanity: contracts compile
```

### Wallets and funds

| Role | Env | Needs | Notes |
| --- | --- | --- | --- |
| Deployer / admin | (deploy only) | native gas on every chain | becomes hub `DEFAULT_ADMIN_ROLE` + `PAUSER_ROLE`; keep it cold after deploy |
| Operator (hot) | `OPERATOR_PRIVATE_KEY` | native gas on every chain + a little USDC on Arc | signs sweep/payout/burn/`receiveMessage`; gets `OPERATOR_ROLE` |
| Treasury | `ARC_TREASURY_ADDRESS` | none (receiver) | USDC lands here on Arc; may be a cold EOA or multisig |
| Payer (test) | (local only) | testnet USDC + native gas | only to send the end-to-end test payment |

- Native gas: ETH on Sepolia/Base/Arb/OP, POL on Amoy, AVAX on Fuji. **On Arc the
  native gas token is USDC**, so the operator needs USDC on Arc for the final
  `receiveMessage`.
- Testnet USDC: Circle testnet faucet (per chain) or the chain's faucet.
- Use **distinct** deployer and operator keys. The deployer should not be the hot
  operator.

### RPC endpoints

Public RPCs are rate-limited and fine for a first run, but the watcher and
dispatcher poll/send on every configured chain. Use a provider you control:

```bash
export RPC_5042002=https://rpc.testnet.arc.io
export RPC_84532=https://sepolia.base.org
export RPC_11155111=https://ethereum-sepolia-rpc.publicnode.com
```

The gateway reads `RPC_URL_<chainId>` (see `server/rpc.ts`). Set the same values in
`.env` before starting live.

---

## 3. Deploy the contracts (per chain)

Run from the upstream contracts project (`../unistable`), which holds
`DepositForwarder.sol`, `DepositForwarderFactory.sol`, `UniStableHub.sol`,
`MockStableSwapAdapter.sol`.

### 3.1 Pick a fresh deployer and verify nonce 0

The deployer must be fresh (nonce `0`) on **every** chain before you start. If it
isn't, either use a brand-new key or switch to the `Create2Factory` method.

```bash
export DEPLOYER_KEY=0x...          # fresh, dedicated, funded
export ADMIN=0x...                 # == address of DEPLOYER_KEY
export OPERATOR=0x...              # hot operator EOA
export ARC_TREASURY=0x...

cast wallet address --private-key "$DEPLOYER_KEY"     # must equal $ADMIN
cast nonce "$ADMIN" --rpc-url "$RPC_84532"            # must be 0
```

### 3.2 Constructor-argument files

Create JSON args (one array per contract) in the contracts project:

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

Replace the placeholders. The hub/adapter use `[]` on purpose (see §1).

### 3.3 Deploy — adapter, hub, factory — in order, on each chain

Use the **same** `ADMIN`/`OPERATOR`/args on every chain and do **not** send other
transactions from the deployer until all three are deployed on that chain.

```bash
cd ../unistable
export RPC=https://sepolia.base.org        # repeat the block per chain
export CHAIN=84532

ADAPTER=$(forge create MockStableSwapAdapter \
  --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" \
  --constructor-args-path args/adapter.json --json | jq -r .deployedTo)

# fill args/hub.json with $ADAPTER, then:
HUB=$(forge create UniStableHub \
  --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" \
  --constructor-args-path args/hub.json --json | jq -r .deployedTo)

# fill args/factory.json with $HUB, then:
FACTORY=$(forge create DepositForwarderFactory \
  --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" \
  --constructor-args-path args/factory.json --json | jq -r .deployedTo)

IMPL=$(cast call "$FACTORY" "implementation()(address)" --rpc-url "$RPC")

echo "chain=$CHAIN adapter=$ADAPTER hub=$HUB factory=$FACTORY impl=$IMPL"
mkdir -p deployments
echo "{\"chain\":$CHAIN,\"adapter\":\"$ADAPTER\",\"hub\":\"$HUB\",\"factory\":\"$FACTORY\",\"impl\":\"$IMPL\"}" \
  > "deployments/$CHAIN.json"
```

Repeat for each chain in `PAYMENTS_CHAINS` **and Arc** (`5042002`). If you omit a
source chain's hub, live sweeps on that chain fail with
`needs ... HUB_ADDRESS_<chainId>`.

### 3.4 Verify all chains share the addresses

```bash
# Every file must show the same hub/factory/impl.
jq -s 'map({chain, hub, factory, impl})' deployments/*.json
```

If `factory`/`impl` differ across chains, **stop**: the single deposit address
would be wrong on some chains. Re-check that the deployer was at nonce 0 and that
the args were byte-identical (empty token lists).

### 3.5 Enable USDC on each hub (admin tx)

The hub is deployed with no supported tokens; enable the chain's USDC:

```bash
export HUB=0x...           # same address on every chain
# Arc testnet USDC = 0x3600000000000000000000000000000000000000
# Base Sepolia    = 0x036CbD53842c5426634e7929541eC2318f3dCF7e
cast send "$HUB" "setSupportedToken(address,bool)" "$USDC" true \
  --rpc-url "$RPC" --private-key "$DEPLOYER_KEY"
```

### 3.6 Verify role / pause / predict

```bash
ROLE=$(cast call "$HUB" "OPERATOR_ROLE()(bytes32)" --rpc-url "$RPC")
cast call "$HUB" "hasRole(bytes32,address)(bool)" "$ROLE" "$OPERATOR" --rpc-url "$RPC"   # true
cast call "$HUB" "paused()(bool)" --rpc-url "$RPC"                                        # false

# sample salt for invoice id "inv_sample"
SALT=$(cast keccak "arcpay:invoice:v1:inv_sample")
cast call "$FACTORY" "predict(bytes32)(address)" "$SALT" --rpc-url "$RPC"
```

The `predict` value must match on every chain and must equal what the gateway
reports as `deposit_address` for that invoice (checked by `verify:live`).

---

## 4. Configure the gateway (`arcusdc-wallet/.env`)

Start from `.env.example`, then set the live values. Bun auto-loads `.env`.

```dotenv
PAYMENTS_NETWORK=testnet
PAYMENTS_MODE=live
PUBLIC_BASE_URL=https://pay.example.com
PORT=8787

DATABASE_URL=postgres://arcpay:arcpay@localhost:5432/arcpay

# Start small: Arc + one source chain. Expand once a sweep succeeds.
PAYMENTS_CHAINS=5042002,84532
CONFIRMATIONS=2
WATCH_POLL_MS=8000

# ── Deployed contracts (identical addresses on every chain) ──
FACTORY_ADDRESS=0x...
FORWARDER_IMPL_ADDRESS=0x...
HUB_ADDRESS=0x...
ARC_TREASURY_ADDRESS=0x...

# ── Operator hot wallet ──
OPERATOR_PRIVATE_KEY=0x...

# ── RPCs (own providers in any serious run) ──
RPC_URL_5042002=https://rpc.testnet.arc.io
RPC_URL_84532=https://sepolia.base.org

# ── Hosted wallet settings + API keys ──
ADMIN_PASSWORD=replace_me_min_8_chars
# ADMIN_SESSION_SECONDS=43200
# Generate keys in /settings; or bootstrap them here (only SHA-256 is stored):
# SECRET_KEY=sk_test_replace_me_with_32_bytes_of_entropy
# PUBLISHABLE_KEY=pk_test_replace_me_too

# ── Webhooks ──
WEBHOOK_URL=https://shop.example.com/arcpay/webhook
WEBHOOK_SECRET=whsec_replace_me

ALLOW_DEMO_PAY=false
INVOICE_TTL_SECONDS=3600
```

Generate keys with, e.g., `openssl rand -hex 32` and prefix them
`sk_test_`/`pk_test_`. The prefix is cosmetic; authentication is by SHA-256 hash.

Constraint check: `DATABASE_URL` uses `db:5432` inside Docker Compose and
`localhost:5432` outside. Docker Compose overrides it automatically.

---

## 5. Preflight (read-only)

The preflight connects to every configured chain and checks the invariants without
signing anything.

```bash
bun run migrate          # ensure schema (also runs automatically at startup)
bun run verify:live
```

Expected output shape:

```
PASS  [config] PAYMENTS_MODE=live — live
PASS  [config] addressMode=factory (factory + impl set) — factory
PASS  [config] ARC_TREASURY_ADDRESS set — 0x...
PASS  [Base Sepolia 84532] factory has code — 0x...
PASS  [Base Sepolia 84532] factory.implementation() matches FORWARDER_IMPL_ADDRESS — 0x...
PASS  [Base Sepolia 84532] CREATE2 prediction matches gateway — 0x...
PASS  [Base Sepolia 84532] hub supports USDC 0x036C... — true
PASS  [Base Sepolia 84532] hub grants OPERATOR_ROLE to operator — 0x...
PASS  [Base Sepolia 84532] hub is not paused — true
PASS  [Base Sepolia 84532] operator has gas — 0.01 native
...
N/N checks passed
Preflight OK — safe to serve live traffic.
```

After you create a real invoice, re-run it against that invoice to confirm the
deposit address is the on-chain CREATE2 address on every chain:

```bash
bun run verify:live inv_abc123
```

Exit code is `0` only when every check passes. Common failures are in §9.

---

## 6. Start the gateway and confirm live startup

```bash
bun run server           # or: docker compose up --build -d
```

The startup log must show `mode=live` and `addressMode=factory`:

```
[arcpay] listening on :8787 network=testnet mode=live addressMode=factory chains=5042002,84532
```

Sanity checks:

```bash
curl -s localhost:8787/health
# {"ok":true,"network":"testnet","mode":"live",...}
curl -s localhost:8787/v1/config | jq '{mode,addressMode,chains}'
# addressMode must be "factory"
```

> **Cursor warm-up:** on first run the watcher initialises each chain cursor at
> the current finalized head and does **not** replay history. Start the server,
> wait at least one `WATCH_POLL_MS` interval (two is safer) **before** sending a
> test deposit, or the transfer can fall behind the cursor and be missed.

---

## 7. Real end-to-end test (Base Sepolia → Arc)

### 7.1 Create an invoice

```bash
curl -s localhost:8787/v1/invoices \
  -H "Authorization: Bearer $SECRET_KEY" -H 'content-type: application/json' \
  -d '{"amount":"1.00","external_id":"live-test-1","description":"live e2e"}' | tee inv.json | jq

INV_ID=$(jq -r .invoice.id inv.json)
DEPOSIT=$(jq -r .invoice.deposit_address inv.json)
```

Confirm the address:

```bash
bun run verify:live "$INV_ID"     # every chain: invoice deposit address matches on-chain predict
```

### 7.2 Send USDC to the deposit address on the source chain

From a faucet-funded payer wallet (exact amount required to reach `paid`; partial
payments accumulate until the invoice expires):

```bash
cast send 0x036CbD53842c5426634e7929541eC2318f3dCF7e \
  "transfer(address,uint256)" "$DEPOSIT" 1000000 \
  --rpc-url "$RPC_84532" --private-key "$PAYER_KEY"
# 1000000 = 1.00 USDC (6 decimals)
```

### 7.3 Watch the lifecycle

```bash
# Detection + confirmation (Base Sepolia)
curl -s "localhost:8787/v1/invoices/$INV_ID/payments" -H "Authorization: Bearer $SECRET_KEY" | jq

# Invoice should reach paid once the payment is finalized and confirmed
curl -s "localhost:8787/v1/invoices/$INV_ID" -H "Authorization: Bearer $SECRET_KEY" | jq .invoice.status

# Webhook deliveries (detected → confirmed → sweep.*)
curl -s "localhost:8787/v1/webhooks/deliveries?limit=20" -H "Authorization: Bearer $SECRET_KEY" | jq
```

Expected event order:

```
payment.detected → payment.confirmed → invoice.paid
sweep.submitted (burn tx) → sweep.completed (all tx hashes)
# or, if the Arc mint failed after the burn:
sweep.submitted → sweep.reconciliation_required (sweep stays submitted)
```

### 7.4 Inspect the sweep transaction hashes

```sql
select id, invoice_id, source_chain_id, amount_micro, status, tx_hashes, error
from sweeps where invoice_id = 'inv_...' order by created_at desc;
```

`tx_hashes` order on a cross-chain sweep:

1. `factory.sweep(salt, usdc)` — source chain
2. `hub.payout(salt, usdc, operator, amount)` — source chain
3. `approve(messenger, amount)` — source chain
4. `CCTP depositForBurn(...)` — source chain (`sweep.submitted` fires here)
5. `MessageTransmitter.receiveMessage(...)` — **Arc** (mint to treasury)

Open them on the chain explorers (`sepolia.basescan.org`,
`explorer.testnet.arc.io`) and confirm the treasury USDC balance on Arc rose by the
swept amount.

### 7.5 Verify the webhook signature

Use the SDK (see `README.md` and `scripts/webhook-e2e.ts`):

```js
import { verifyWebhookSignature } from './sdk/arcpay.js'
const ok = await verifyWebhookSignature({ rawBody, header, secret })
```

Reject on bad signature **and** stale `t=` (the verifier already enforces a window).

---

## 8. Operations and reconciliation

- **Sweeps in `submitted`** are not retried automatically. The worker only picks up
  `pending`. If the process died between the burn and the Arc mint, finish it
  manually (§8.1). Post-burn failures are recorded in `sweeps.error` and emit
  `sweep.reconciliation_required`; the sweep is **not** downgraded to `failed`.
- **Watcher scope**: only `open` invoices are scanned. A second payment after an
  invoice is `paid` is not detected as overpay. Cancel/re-issue instead.
- **History**: chain cursors start at the current head on first run; deposits made
  before the watcher first polls are not replayed.
- **Expiry**: `expireDueInvoices()` runs each tick; expired invoices are removed
  from the watcher address set.
- **Gas**: top up the operator's native balance on every configured chain and its
  Arc USDC. A drained operator stalls sweeps (they will retry as new ticks run, but
  a failed sweep is marked `failed` and needs manual recovery).
- **Rate limit**: `RATE_LIMIT_PER_MIN` is per source IP. Behind a reverse proxy set
  `TRUST_PROXY=true` so `X-Forwarded-For` is honored; leave it off when directly
  exposed (otherwise clients can spoof the header).

### 8.1 Reconcile a stuck `submitted` sweep

```sql
select id, invoice_id, source_chain_id, tx_hashes from sweeps where status='submitted';
```

Find the burn tx (4th hash). Fetch the CCTP attestation:

```bash
curl -s "https://iris-api-sandbox.circle.com/v2/messages/<SOURCE_DOMAIN>?transactionHash=<BURN_TX>" \
  | jq '.messages[] | select(.status=="complete") | {message,attestation}'
```

Call `receiveMessage` on Arc and record the mint tx:

```bash
export ARC_TRANSMITTER=0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275   # testnet
cast send "$ARC_TRANSMITTER" "receiveMessage(bytes,bytes)" "$MESSAGE" "$ATTESTATION" \
  --rpc-url "$RPC_5042002" --private-key "$OPERATOR_PRIVATE_KEY"
```

Then close the ledger:

```sql
update sweeps
set status='completed', tx_hashes = tx_hashes || '["<MINT_TX>"]'::jsonb, updated_at=now()
where id='swp_...';

update payments set status='swept'
where invoice_id='inv_...' and chain_id=84532 and status='confirmed';
```

If the burn itself failed (e.g. `maxFee`/finality), mark the sweep `failed`, set its
payments to `sweep_failed`, and resolve the source-chain funds manually.

---

## 9. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Startup: `PAYMENTS_MODE=live requires OPERATOR_PRIVATE_KEY` | key missing/malformed | set `0x` + 64 hex chars |
| Startup: `requires ARC_TREASURY_ADDRESS` | treasury unset | set it |
| Startup: `requires FACTORY_ADDRESS and FORWARDER_IMPL_ADDRESS` | live with demo addresses | set both; there is no demo fallback in live |
| Startup: `requires HUB_ADDRESS ... for: <chains>` | a configured chain has no hub | set `HUB_ADDRESS` (same address on every chain) or per-chain overrides |
| Webhook endpoint rejected (`INVALID_WEBHOOK_URL`) | target is private/link-local or non-http(s) | use a public URL, or `WEBHOOK_ALLOW_PRIVATE=true` for local dev only |
| Preflight: `CREATE2 prediction matches gateway` FAIL | factory/impl differ per chain, or impl env wrong | re-check §3.4; `FORWARDER_IMPL` must equal `factory.implementation()` on **every** chain |
| Preflight: `hub supports USDC` FAIL | `setSupportedToken` not called | §3.5 on that chain |
| Preflight: `OPERATOR_ROLE` FAIL | operator EOA differs from hub constructor arg | redeploy hub with correct operator, or grant role as admin |
| Preflight: `operator has gas` FAIL | operator unfunded | fund native gas (USDC on Arc) |
| Payment never detected | sent before cursor warm-up, or not enough confirmations, or wrong chain not in `PAYMENTS_CHAINS` | wait for `CONFIRMATIONS` blocks; include the chain; re-send after warm-up |
| `unsupported token` on sweep | hub missing chain USDC | §3.5 |
| `InsufficientAccountBalance` on payout | amount mismatch vs swept balance | investigate; do not hand-edit balances |
| Sweep stuck `submitted` | attestation not complete / process restarted | §8.1 |
| Attestation timeout | Circle delayed, or wrong source domain | retry; verify `cctpDomain` in `server/chains.ts` |
| `receiveMessage` reverts | already minted / wrong transmitter | check the burn message hash and Arc transmitter |
| Webhook deliveries failing | endpoint down / 5xx | check `last_error`/`last_http_status`; retries back off |
| `404 Demo payments are disabled` | expected in live | use real USDC, or set `ALLOW_DEMO_PAY=true` **and** `ALLOW_DEMO_PAY_IN_LIVE=true` for a rehearsal |

Useful introspection:

```sql
select chain_id, last_block, updated_at from chain_cursors order by chain_id;
select id, status, amount_micro, tx_hash from payments order by detected_at desc limit 20;
select type, object_id, created_at from events order by created_at desc limit 30;
```

---

## 10. Mainnet checklist (before flipping `PAYMENTS_NETWORK=mainnet`)

- [ ] External audit of the hub, forwarder, and factory.
- [ ] Replace the mock adapter with a no-op (USDC-only) or audited venue adapter.
- [ ] Verify the CCTP v2 token messenger/transmitter and Arc domain against Circle's
      current docs for **each** chain.
- [ ] Set `CONFIRMATIONS` to a conservative depth per chain (e.g. 12+ on L1s).
- [ ] Dedicated, rate-limit-friendly RPCs for every chain; monitor head lag.
- [ ] Operator key in a KMS/HSM or tightly bounded hot wallet; low balance, refilled
      by an alerting process. Never on disk in plaintext if avoidable.
- [ ] Treasury as a multisig/cold address; verify the mint recipient encoding.
- [ ] Pause/monitoring: alert on `sweep.failed`, stuck `submitted`, low operator gas,
      and webhook failure rate. The deployer holds `PAUSER_ROLE`.
- [ ] Back up Postgres (invoices, payments, sweeps, chain cursors) and test restore.
- [ ] Rotate API keys (`revoke` old `api_keys` rows) and webhook secrets.
- [ ] Rehearse §8.1 reconciliation and at least one rollback.

---

## Appendix A — live env reference

| Var | Required | Purpose |
| --- | --- | --- |
| `PAYMENTS_NETWORK` | yes | `testnet` or `mainnet` |
| `PAYMENTS_MODE` | yes | must be `live` |
| `PAYMENTS_CHAINS` | no | comma-separated chain ids (default: all for network) |
| `FACTORY_ADDRESS` | yes | global forwarder factory (same on every chain) |
| `FORWARDER_IMPL_ADDRESS` | yes | `factory.implementation()` (same on every chain) |
| `HUB_ADDRESS` | yes | custody hub (same on every chain); **avoid** per-chain overrides |
| `ARC_TREASURY_ADDRESS` | yes | USDC destination on Arc |
| `OPERATOR_PRIVATE_KEY` | yes | hot signer with `OPERATOR_ROLE` |
| `RPC_URL_<chainId>` | recommended | per-chain RPC; defaults are public |
| `CONFIRMATIONS` | no | block depth before detection (default 2 testnet / 12 mainnet) |
| `WATCH_POLL_MS` | no | watcher tick interval |
| `INVOICE_TTL_SECONDS` | no | invoice lifetime |
| `ADMIN_PASSWORD` | for `/settings` | operator password (8+ chars); unset disables the settings page |
| `ADMIN_SESSION_SECONDS` | no | admin session lifetime in seconds (default 43200) |
| `SECRET_KEY` / `PUBLISHABLE_KEY` | optional | bootstrap API keys (hashed at rest); create/revoke in `/settings` |
| `WEBHOOK_URL` / `WEBHOOK_SECRET` | optional | bootstrap webhook endpoint |
| `WEBHOOK_ALLOW_PRIVATE` | no | allow private webhook targets (local dev only) |
| `TRUST_PROXY` | no | honor `X-Forwarded-For` (only behind a trusted proxy) |
| `ALLOW_DEMO_PAY` | no | keep `false` in live |
| `ALLOW_DEMO_PAY_IN_LIVE` | no | second explicit opt-in if demo pay in live is ever required |

## Appendix B — contract constructors

| Contract | Constructor | Notes |
| --- | --- | --- |
| `MockStableSwapAdapter` | `(address owner, address[] supportedTokens)` | testnet only; pass `[]` |
| `UniStableHub` | `(address admin, address operator, address[] supportedTokens, IStableSwapAdapter adapter)` | pass `[]` then `setSupportedToken(usdc, true)` |
| `DepositForwarderFactory` | `(address hub)` | deploys its own `DepositForwarder` impl in the constructor |

Key methods used by the gateway (see `server/rpc.ts` ABIs):

```
factory.predict(bytes32) -> address
factory.sweep(bytes32 accountId, address token)          # deploys clone if needed
hub.payout(bytes32 accountId, address token, address to, uint256 amount)   # OPERATOR_ROLE
CCTP TokenMessengerV2.depositForBurn(...)
CCTP MessageTransmitterV2.receiveMessage(bytes,bytes)
```

## Appendix C — CCTP v2 facts used

| Network | TokenMessenger | MessageTransmitter | Iris API |
| --- | --- | --- | --- |
| testnet | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA` | `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` | `https://iris-api-sandbox.circle.com` |
| mainnet | `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d` | `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64` | `https://iris-api.circle.com` |

The dispatcher burns with `minFinalityThreshold = 2000` (finalized) and
`maxFee = 0`, then polls Iris `/v2/messages/<sourceDomain>?transactionHash=<burn>`
until `status=complete`, and calls `receiveMessage` on Arc.
