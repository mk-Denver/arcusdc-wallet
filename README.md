# arcusdc-wallet

A self-hosted **USDC payment gateway on Arc**. Accept USDC from **any supported chain**
without making the payer choose a chain, create invoices, and validate payment from your
own backend with signed webhooks or polling.

- **Chain-agnostic pay-in.** Every invoice gets one deterministic deposit address. The same
  address works on Ethereum, Base, Arbitrum, OP, Polygon, Avalanche and Arc testnet/mainnet.
  A background watcher detects the USDC transfer, waits for confirmations, and credits the invoice.
- **Invoices + checkout.** Create an invoice server-side, get a `client_secret` and a hosted
  checkout URL. Works for web (redirect/iframe) and mobile (in-app browser + deep link).
- **Payment validation.** HMAC-signed webhooks with retries and replay protection, plus a
  status endpoint for polling.
- **Self-hosted.** One `docker compose up`. Postgres for state, operator key in the environment,
  no third-party custody.
- **switchable network.** `PAYMENTS_NETWORK=testnet|mainnet` and `PAYMENTS_MODE=simulate|live`.

> Testnet/demo first. Live settlement moves real funds — read the security notes before mainnet.

## Architecture

```
payer ──USDC──▶ per-invoice deposit address (same on every chain)
                      │
              watcher (USDC Transfer logs, N confirmations)
                      │
                invoice paid ──▶ webhook + pollable status
                      │
              settlement worker (live):
              factory.sweep ─▶ hub ─▶ operator ─▶ CCTP burn ─▶ attestation ─▶ mint to Arc treasury
```

In `PAYMENTS_MODE=simulate` the deposit detection and settlement are simulated (no key, no chain
writes) so you can integrate the API immediately. `POST /v1/dev/pay` (and the checkout page's
"Simulate payment" button) drives the happy path.

## Quick start

```bash
cp .env.example .env
# set ADMIN_PASSWORD in .env (8+ characters)
docker compose up --build
```

Open `http://localhost:8787/settings`, log in with your admin password, and generate a
**secret** key (server-side) and a **publishable** key (browser/mobile). Each key is shown in
plaintext exactly once. Use the secret key in the curl examples below.

Prefer env bootstrap keys? Set `SECRET_KEY` / `PUBLISHABLE_KEY`; they are inserted on startup
and also listed on the settings page.

Running without Docker:

```bash
bun install
createdb arcpay           # or point DATABASE_URL at any Postgres
bun run migrate
bun run dev               # http://localhost:8787
```

## Manage API keys (hosted wallet settings)

`/settings` is protected by `ADMIN_PASSWORD` (unset disables the page):

- Create multiple labeled **secret** and **publishable** keys.
- Keys are stored as SHA-256 hashes and shown in plaintext only once.
- Revoke a key at any time; its next API call returns `401`.
- Admin sessions use an HttpOnly, SameSite=Strict signed cookie; logging out clears it.

Never ship a secret key to a browser or mobile app. If the page is publicly reachable, put it
behind TLS (and consider restricting `/settings` at your reverse proxy).

## Create an invoice (server-side, secret key)

```bash
curl -s http://localhost:8787/v1/invoices \
  -H "Authorization: Bearer $SECRET_KEY" \
  -H "Idempotency-Key: order-1234" \
  -H 'content-type: application/json' \
  -d '{
    "amount": "25.00",
    "external_id": "order-1234",
    "description": "Pro plan",
    "success_url": "https://shop.example.com/thanks",
    "mobile_deep_link": "shopapp://checkout/return",
    "metadata": { "customer": "cus_42" }
  }'
```

Response:

```json
{
  "invoice": { "id": "inv_...", "status": "open", "amount": "25", "deposit_address": "0x..." },
  "client_secret": "cs_...",
  "checkout_url": "http://localhost:8787/checkout#token=cs_..."
}
```

`client_secret` is a short-lived, invoice-scoped bearer token. It is **never** put in a URL query —
the hosted page reads it from the `#fragment`. Never expose the secret key to a client.

## Validate payment

### Webhooks (recommended)

Register an endpoint (or set `WEBHOOK_URL`/`WEBHOOK_SECRET` in `.env`):

```bash
curl -s http://localhost:8787/v1/webhooks/endpoints \
  -H "Authorization: Bearer $SECRET_KEY" -H 'content-type: application/json' \
  -d '{"url":"https://shop.example.com/arcpay/webhook"}'
```

Events: `invoice.created`, `payment.detected`, `payment.confirmed`, `invoice.paid`,
`invoice.overpaid`, `invoice.underpaid`, `invoice.expired`, `invoice.cancelled`,
`sweep.submitted`, `sweep.completed`, `sweep.failed`, `sweep.reconciliation_required`.

Payloads are signed: header `x-arcpay-signature: t=<unix>,v1=<hex hmac_sha256>` over `${t}.${rawBody}`.
Verify with the SDK:

```js
import { verifyWebhookSignature } from './sdk/arcpay.js'

app.post('/arcpay/webhook', async (req, res) => {
  const ok = await verifyWebhookSignature({
    rawBody: req.rawBody,                       // exact bytes, before JSON.parse
    header: req.headers['x-arcpay-signature'],
    secret: process.env.ARCPAY_WEBHOOK_SECRET,
  })
  if (!ok) return res.status(400).send('bad signature')
  const event = JSON.parse(req.rawBody)
  if (event.type === 'invoice.paid') { /* fulfil order */ }
  res.sendStatus(200)
})
```

Deliveries retry with exponential backoff (10 attempts). Inspect them at
`GET /v1/webhooks/deliveries`.

### Polling

```bash
curl -s http://localhost:8787/v1/invoices/inv_... -H "Authorization: Bearer $SECRET_KEY"
```

`status` moves `open → paid | overpaid | underpaid | expired | cancelled`. `amount_paid` accumulates
across partial payments; cross-chain payments are summed per invoice.

## Integrate a web app

**Redirect (simplest):** send the browser to `checkout_url`. On payment the page redirects to
`success_url` (or shows a success screen).

**Embed / poll in a SPA:** use the SDK with the publishable key + client secret from your backend.

```js
import { getCheckoutSession } from './sdk/arcpay.js'

const session = await getCheckoutSession({
  baseUrl: 'https://pay.example.com',
  token: clientSecret,            // from your backend, never the secret key
  publishableKey: 'pk_test_...',  // safe to ship in the browser
})
console.log(session.invoice.status) // open / paid / ...
```

## Integrate a mobile app (deep link)

Recommended pattern — no wallet/crypto code in your app:

1. Your backend creates the invoice and returns `client_secret`.
2. Open the hosted checkout in an **in-app browser**:
   - iOS: `ASWebAuthenticationSession` / `SFSafariViewController`
   - Android: Chrome Custom Tabs
   - React Native: `expo-web-browser` / `react-native-inappbrowser-reborn`
3. Pass `mobile_deep_link` (e.g. `shopapp://checkout/return`). When paid, the page redirects to it.
4. The app **does not trust the redirect**. On return, ask your backend (which received the signed
   webhook) for the authoritative status, or call `getCheckoutSession` again.

Why this is secure: the deep link only carries a non-secret flow signal; the app receives no secret
key; settlement is confirmed server-to-server by the signed webhook. Register **Universal Links /
App Links** for your domain so only your app can claim the return URL.

```js
import * as WebBrowser from 'expo-web-browser'
const { checkout_url } = await createInvoiceOnYourBackend()
await WebBrowser.openBrowserAsync(checkout_url) // returns when the deep link fires
// then re-check status against your backend / getCheckoutSession
```

## HTTP API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/` | – | redirect to `/settings` |
| GET | `/health` | – | liveness |
| GET | `/v1/config` | – | network, mode, chains, hub |
| GET | `/checkout` | – | hosted page (reads `#token=`) |
| GET | `/settings` | admin login | hosted wallet settings |
| GET | `/v1/admin/session` | cookie | admin enabled/authenticated state |
| POST | `/v1/admin/login` | password | set admin session cookie |
| POST | `/v1/admin/logout` | cookie | clear admin session |
| GET | `/v1/admin/keys` | admin | list API keys (prefix only) |
| POST | `/v1/admin/keys` | admin | create a key (plaintext returned once) |
| POST | `/v1/admin/keys/:id/revoke` | admin | revoke a key |
| POST | `/v1/invoices` | secret | create invoice (`Idempotency-Key` supported) |
| GET | `/v1/invoices` | secret | list (`?status=&limit=`) |
| GET | `/v1/invoices/:id` | secret | fetch |
| POST | `/v1/invoices/:id/cancel` | secret | cancel an open invoice |
| GET | `/v1/invoices/:id/payments` | secret | payments for an invoice |
| GET | `/v1/sessions/current` | session token (+ optional publishable) | checkout status |
| POST | `/v1/dev/pay` | session token, test mode | simulate a payment |
| POST | `/v1/webhooks/endpoints` | secret | add endpoint |
| GET | `/v1/webhooks/endpoints` | secret | list endpoints |
| GET | `/v1/webhooks/deliveries` | secret | delivery log |
| POST | `/v1/webhooks/test` | secret | send a test event |

Errors are `{ "error": { "code", "message", "details?" } }` with a matching HTTP status.

## Going live (mainnet/testnet)

Live settlement uses the deterministic forwarder + hub contracts. You must deploy them (once) at
the **same address on every chain** so the per-invoice deposit address is identical everywhere.

> Full step-by-step guide: [`docs/LIVE-TESTNET-RUNBOOK.md`](docs/LIVE-TESTNET-RUNBOOK.md)
> (contract deployment, `.env`, preflight, real end-to-end test, reconciliation, troubleshooting).

1. Deploy `DepositForwarderFactory` (which deploys its `DepositForwarder` implementation) and the
   custody hub at deterministic addresses on each source chain and on Arc. Contract sources live in
   the upstream `unistable` project (`DepositForwarder.sol`, `DepositForwarderFactory.sol`,
   `UniStableHub.sol`).
2. Set `FACTORY_ADDRESS`, `FORWARDER_IMPL_ADDRESS`, `HUB_ADDRESS` (or `HUB_ADDRESS_<chainId>`),
   `ARC_TREASURY_ADDRESS`, and a funded `OPERATOR_PRIVATE_KEY` with operator/payout role.
3. Set `PAYMENTS_MODE=live`, `PAYMENTS_NETWORK=testnet|mainnet`, and run.
4. Fund the operator with native gas on every source chain and a little USDC on Arc for
   `receiveMessage`.
5. Run the read-only preflight before serving traffic: `bun run verify:live` (and
   `bun run verify:live <invoice_id>` to check a live invoice's deposit address on-chain).

Live settlement per payment: `factory.sweep → hub.payout → approve → CCTP depositForBurn →
attestation → MessageTransmitter.receiveMessage` on Arc. `sweeps` tracks each tx hash; a sweep left
in `submitted` needs manual reconciliation.

## Production checklist

- Set `ADMIN_PASSWORD` (8+ characters) and generate keys from `/settings`; or set
  `SECRET_KEY` / `PUBLISHABLE_KEY`. Revoke keys you no longer use.
- Use your own RPC providers (`RPC_URL_<chainId>`); public RPCs are rate-limited.
- Terminate TLS and put the service behind a reverse proxy; set `PUBLIC_BASE_URL` to the https URL.
- Raise `CONFIRMATIONS` for mainnet finality; keep chain cursors backed up.
- Do **not** expose the operator private key to any client. Prefer a dedicated hot wallet with a
  bounded balance; audit the contracts before mainnet.
- Webhooks: verify signatures and reject stale timestamps (the SDK does both).

## Layout

```
server/  config, chains, addresses (CREATE2), db (Bun.SQL), invoices, payments,
         watcher, dispatcher (sweep + CCTP), webhooks (outbox), api (Hono), index
public/  checkout.html (hosted page), settings.html (API key management)
sdk/     arcpay.js (server + browser client, webhook verifier)
```

## Tests

```bash
bun run test        # unit tests
bun run typecheck
```

## License

MIT — see [LICENSE](LICENSE).
