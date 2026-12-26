import { Hono, type Context } from 'hono'
import { getConnInfo } from 'hono/bun'
import { cors } from 'hono/cors'
import QRCode from 'qrcode'
import { config } from './config'
import { sql } from './db'
import { clientConfig, serializeInvoice, serializePayment } from './serialize'
import { ApiError, badRequest, notFound, unauthorized } from './errors'
import {
  adminEnabled,
  assertSameOrigin,
  clearAdminSession,
  isAdminRequest,
  requireAdmin,
  setAdminCookie,
  verifyAdminPassword,
  configuredAdminPassword,
} from './admin'
import { createApiKey, hashToken, listApiKeys, requireKey, revokeApiKey } from './keys'
import { withIdempotency } from './idempotency'
import { cancelInvoice, createInvoice, listInvoices, mustGetInvoice } from './invoices'
import { listPaymentsForInvoice, simulatePayment, verifyPaymentQuery } from './payments'
import { createEndpoint, emitEvent, listDeliveries, listEndpoints, WebhookUrlError } from './webhooks'
import { toMicro } from './money'
import {
  adminInvoiceDetail,
  listWalletActivity,
  quoteWalletSend,
  sendWalletUsdc,
  simulateWalletReceive,
  walletOverview,
} from './wallet'
import type { InvoiceRow, TakeResponse } from './types'

const rateBuckets = new Map<string, { count: number; resetAt: number }>()
const adminLoginBuckets = new Map<string, { count: number; resetAt: number }>()
let lastEviction = 0

function clientKey(c: Context): string {
  if (config.trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
    if (forwarded) return forwarded
  }
  try {
    return getConnInfo(c).remote.address ?? 'local'
  } catch {
    return 'local'
  }
}

function evictStaleBuckets(now: number): void {
  if (now - lastEviction < 60_000) return
  lastEviction = now
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt < now) rateBuckets.delete(key)
  }
  for (const [key, bucket] of adminLoginBuckets) {
    if (bucket.resetAt < now) adminLoginBuckets.delete(key)
  }
}

function adminLoginLimit(c: Context): void {
  const now = Date.now()
  const ip = clientKey(c)
  const bucket = adminLoginBuckets.get(ip)
  if (!bucket || bucket.resetAt < now) {
    adminLoginBuckets.set(ip, { count: 1, resetAt: now + 5 * 60_000 })
    return
  }
  bucket.count += 1
  if (bucket.count > 10) {
    throw new ApiError(429, 'LOGIN_RATE_LIMITED', 'Too many login attempts; try again later')
  }
}

function clearLoginLimit(c: Context): void {
  adminLoginBuckets.delete(clientKey(c))
}

function rateLimit(c: Context): void {
  const now = Date.now()
  evictStaleBuckets(now)
  const ip = clientKey(c)
  const bucket = rateBuckets.get(ip)
  if (!bucket || bucket.resetAt < now) {
    rateBuckets.set(ip, { count: 1, resetAt: now + 60_000 })
    return
  }
  bucket.count += 1
  if (bucket.count > config.rateLimitPerMin) {
    throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, slow down')
  }
}

function parseLimit(raw: string | undefined, fallback = 50): number {
  const value = Number(raw ?? fallback)
  if (!Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), 1), 200)
}

function serializeVerification(result: Awaited<ReturnType<typeof verifyPaymentQuery>>) {
  const payment = result.payment ? serializePayment(result.payment) : null
  return {
    query: result.query,
    match: result.match,
    verified: result.verified,
    payment_confirmed: result.payment_confirmed,
    invoice_paid: result.invoice_paid,
    invoice: result.invoice ? serializeInvoice(result.invoice) : null,
    payment,
    payment_status: payment?.status ?? null,
    payment_amount: payment?.amount ?? null,
    payments: result.payments.map(serializePayment),
  }
}

async function readJson(c: Context): Promise<Record<string, unknown>> {
  const raw = await c.req.text()
  if (!raw.trim()) return {}
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    /* fallthrough */
  }
  throw badRequest('INVALID_JSON', 'Request body must be a JSON object')
}

function optString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw badRequest('INVALID_FIELD', `${field} must be a string`)
  if (value.length > max) throw badRequest('INVALID_FIELD', `${field} must be ${max} characters or fewer`)
  return value
}

function optObject(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw badRequest('INVALID_FIELD', `${field} must be an object`)
  return value as Record<string, unknown>
}

interface SessionContext {
  invoice: InvoiceRow
  session: { id: string; expires_at: string | Date }
}

async function sessionFromToken(c: Context): Promise<SessionContext> {
  const token = c.req.header('x-session-token')
  if (!token) throw unauthorized('x-session-token header is required')

  const publishableKey = c.req.header('x-publishable-key')
  if (publishableKey) {
    const rows = await sql`select kind from api_keys where key_hash = ${hashToken(publishableKey)} and revoked_at is null limit 1`
    if (!rows[0] || rows[0].kind !== 'publishable') throw unauthorized('Invalid publishable key')
  }

  const rows = await sql`select * from checkout_sessions where token_hash = ${hashToken(token)} limit 1`
  const session = rows[0]
  if (!session) throw unauthorized('Invalid checkout session token')
  if (new Date(session.expires_at) <= new Date()) throw new ApiError(410, 'SESSION_EXPIRED', 'Checkout session expired')
  const invoice = await mustGetInvoice(session.invoice_id)
  return { invoice, session: { id: session.id, expires_at: session.expires_at } }
}

export function buildApi(): Hono {
  const app = new Hono()

  app.use(
    '*',
    cors({
      origin: (origin) => origin ?? '*',
      allowHeaders: ['authorization', 'content-type', 'x-api-key', 'x-session-token', 'x-publishable-key', 'idempotency-key'],
      allowMethods: ['GET', 'POST', 'OPTIONS'],
    }),
  )

  app.use('/v1/*', async (c, next) => {
    rateLimit(c)
    await next()
  })

  app.get('/health', (c) => c.json({ ok: true, network: config.network, mode: config.mode, time: new Date().toISOString() }))
  app.get('/v1/config', (c) => c.json(clientConfig()))

  app.get('/', async (c) => {
    const html = await Bun.file(new URL('../public/wallet.html', import.meta.url)).text()
    return c.html(html)
  })

  app.get('/wallet', async (c) => {
    const html = await Bun.file(new URL('../public/wallet.html', import.meta.url)).text()
    return c.html(html)
  })

  app.get('/checkout', async (c) => {
    const html = await Bun.file(new URL('../public/checkout.html', import.meta.url)).text()
    return c.html(html)
  })

  app.get('/settings', async (c) => {
    const html = await Bun.file(new URL('../public/settings.html', import.meta.url)).text()
    return c.html(html)
  })

  app.get('/developers', async (c) => {
    const html = await Bun.file(new URL('../public/settings.html', import.meta.url)).text()
    return c.html(html)
  })

  // ── Admin (hosted wallet settings) ────────────────────────────────────────
  app.get('/v1/admin/session', (c) => c.json({ enabled: adminEnabled(), authenticated: isAdminRequest(c) }))

  app.post('/v1/admin/login', async (c) => {
    if (!adminEnabled()) throw new ApiError(503, 'ADMIN_DISABLED', 'Set ADMIN_PASSWORD to enable wallet settings')
    adminLoginLimit(c)
    assertSameOrigin(c)
    const body = await readJson(c)
    const password = typeof body.password === 'string' ? body.password : ''
    const expected = configuredAdminPassword()
    if (!expected || !verifyAdminPassword(password, expected)) throw unauthorized('Invalid admin password')
    clearLoginLimit(c)
    setAdminCookie(c)
    return c.json({ ok: true })
  })

  app.post('/v1/admin/logout', (c) => {
    clearAdminSession(c)
    return c.json({ ok: true })
  })

  app.get('/v1/admin/keys', async (c) => {
    requireAdmin(c)
    return c.json({ data: await listApiKeys() })
  })

  app.post('/v1/admin/keys', async (c) => {
    requireAdmin(c)
    assertSameOrigin(c)
    const body = await readJson(c)
    const kind = body.kind
    if (kind !== 'secret' && kind !== 'publishable') {
      throw badRequest('INVALID_KIND', 'kind must be "secret" or "publishable"')
    }
    const label = optString(body.label, 'label', 100)?.trim() || undefined
    const created = await createApiKey(kind, label)
    return c.json({ key: created.key, api_key: created.apiKey }, 201)
  })

  app.post('/v1/admin/keys/:id/revoke', async (c) => {
    requireAdmin(c)
    assertSameOrigin(c)
    const revoked = await revokeApiKey(c.req.param('id'))
    if (!revoked) throw notFound('Active API key not found')
    return c.json({ api_key: revoked })
  })

  app.get('/v1/admin/webhooks/endpoints', async (c) => {
    requireAdmin(c)
    return c.json({ data: await listEndpoints() })
  })

  app.post('/v1/admin/webhooks/endpoints', async (c) => {
    requireAdmin(c)
    assertSameOrigin(c)
    const body = await readJson(c)
    const url = optString(body.url, 'url', 2048)
    if (!url) throw badRequest('MISSING_URL', 'url is required')
    const secret = optString(body.secret, 'secret', 256)
    try {
      const endpoint = await createEndpoint(url, secret)
      return c.json({ endpoint }, 201)
    } catch (error) {
      if (error instanceof WebhookUrlError) throw badRequest('INVALID_WEBHOOK_URL', error.message)
      throw error
    }
  })

  app.get('/v1/admin/webhooks/deliveries', async (c) => {
    requireAdmin(c)
    const limit = parseLimit(c.req.query('limit'))
    return c.json({ data: await listDeliveries(limit) })
  })

  app.post('/v1/admin/webhooks/test', async (c) => {
    requireAdmin(c)
    assertSameOrigin(c)
    const eventId = await emitEvent('webhook.test', null, { message: 'Test event from arcusdc-wallet', sent_at: new Date().toISOString() })
    return c.json({ ok: true, event_id: eventId })
  })

  app.get('/v1/admin/verify', async (c) => {
    requireAdmin(c)
    const query = (c.req.query('q') ?? c.req.query('invoice_id') ?? c.req.query('tx_hash') ?? '').trim()
    if (!query) throw badRequest('MISSING_QUERY', 'Provide q, invoice_id, or tx_hash')
    return c.json(serializeVerification(await verifyPaymentQuery(query)))
  })

  // ── Wallet (admin session) ────────────────────────────────────────────────
  app.get('/v1/admin/wallet', async (c) => {
    requireAdmin(c)
    return c.json(await walletOverview())
  })

  app.get('/v1/admin/wallet/activity', async (c) => {
    requireAdmin(c)
    return c.json({ data: await listWalletActivity(parseLimit(c.req.query('limit'))) })
  })

  app.get('/v1/admin/wallet/quote', async (c) => {
    requireAdmin(c)
    return c.json(await quoteWalletSend(c.req.query('to'), c.req.query('amount')))
  })

  app.post('/v1/admin/wallet/send', async (c) => {
    requireAdmin(c)
    assertSameOrigin(c)
    const body = await readJson(c)
    const transfer = await sendWalletUsdc({ to: body.to, amount: body.amount, memo: body.memo })
    return c.json({ transfer }, 201)
  })

  app.post('/v1/admin/wallet/simulate-receive', async (c) => {
    requireAdmin(c)
    assertSameOrigin(c)
    if (!config.allowDemoPay) throw notFound('Demo payments are disabled')
    const body = await readJson(c)
    const transfer = await simulateWalletReceive(body.amount, body.memo)
    return c.json({ transfer }, 201)
  })

  app.get('/v1/admin/invoices', async (c) => {
    requireAdmin(c)
    const status = c.req.query('status') ?? undefined
    const invoices = await listInvoices(status, parseLimit(c.req.query('limit')))
    return c.json({ data: invoices.map(serializeInvoice) })
  })

  app.post('/v1/admin/invoices', async (c) => {
    requireAdmin(c)
    assertSameOrigin(c)
    const body = await readJson(c)
    if (body.amount === undefined) throw badRequest('MISSING_AMOUNT', 'amount is required')
    const { invoice, token } = await createInvoice({
      amount: String(body.amount),
      description: optString(body.description, 'description', 500),
      externalId: optString(body.external_id, 'external_id', 200),
    })
    return c.json(
      {
        invoice: serializeInvoice(invoice),
        client_secret: token,
        checkout_url: `${config.publicBaseUrl}/checkout#token=${token}`,
      },
      201,
    )
  })

  app.get('/v1/admin/invoices/:id', async (c) => {
    requireAdmin(c)
    return c.json(await adminInvoiceDetail(c.req.param('id')))
  })

  // ── Invoices (secret key) ─────────────────────────────────────────────────
  app.post('/v1/invoices', async (c) => {
    const auth = await requireKey(c, ['secret'])
    const body = await readJson(c)
    if (body.amount === undefined) throw badRequest('MISSING_AMOUNT', 'amount is required')

    const idempotencyKey = c.req.header('idempotency-key')
    const scopedKey = idempotencyKey ? `${auth.id}:${idempotencyKey}` : undefined
    const result = await withIdempotency(scopedKey, 'POST', '/v1/invoices', body, async (): Promise<TakeResponse> => {
      const { invoice, token, created } = await createInvoice({
        amount: String(body.amount),
        externalId: optString(body.external_id, 'external_id', 200),
        description: optString(body.description, 'description', 500),
        metadata: optObject(body.metadata, 'metadata'),
        successUrl: optString(body.success_url, 'success_url', 2048),
        cancelUrl: optString(body.cancel_url, 'cancel_url', 2048),
        mobileDeepLink: optString(body.mobile_deep_link, 'mobile_deep_link', 2048),
        expiresInSeconds: typeof body.expires_in === 'number' ? body.expires_in : undefined,
      })
      return {
        status: created ? 201 : 200,
        replayed: false,
        body: {
          invoice: serializeInvoice(invoice),
          client_secret: token,
          checkout_url: `${config.publicBaseUrl}/checkout#token=${token}`,
        },
      }
    })
    return c.json(result.body as object, result.status as 200)
  })

  app.get('/v1/invoices', async (c) => {
    await requireKey(c, ['secret'])
    const status = c.req.query('status') ?? undefined
    const limit = Number(c.req.query('limit') ?? 50)
    const invoices = await listInvoices(status, Number.isFinite(limit) ? limit : 50)
    return c.json({ data: invoices.map(serializeInvoice) })
  })

  app.get('/v1/invoices/:id', async (c) => {
    await requireKey(c, ['secret'])
    const invoice = await mustGetInvoice(c.req.param('id'))
    return c.json({ invoice: serializeInvoice(invoice) })
  })

  app.post('/v1/invoices/:id/cancel', async (c) => {
    await requireKey(c, ['secret'])
    const updated = await cancelInvoice(c.req.param('id'))
    return c.json({ invoice: serializeInvoice(updated) })
  })

  app.get('/v1/invoices/:id/payments', async (c) => {
    await requireKey(c, ['secret'])
    const invoice = await mustGetInvoice(c.req.param('id'))
    const payments = await listPaymentsForInvoice(invoice.id)
    return c.json({ data: payments.map(serializePayment) })
  })

  app.get('/v1/verify', async (c) => {
    await requireKey(c, ['secret'])
    const query = (c.req.query('q') ?? c.req.query('invoice_id') ?? c.req.query('tx_hash') ?? '').trim()
    if (!query) throw badRequest('MISSING_QUERY', 'Provide q, invoice_id, or tx_hash')
    return c.json(serializeVerification(await verifyPaymentQuery(query)))
  })

  // ── Checkout session (publishable key / session token) ────────────────────
  app.get('/v1/sessions/current', async (c) => {
    const { invoice, session } = await sessionFromToken(c)
    const qr = await QRCode.toDataURL(invoice.deposit_address, { margin: 1, width: 240 })
    return c.json({
      invoice: serializeInvoice(invoice),
      session: { id: session.id, expires_at: session.expires_at },
      checkout: {
        deposit_address: invoice.deposit_address,
        qr_png_data_url: qr,
        success_url: invoice.success_url,
        cancel_url: invoice.cancel_url,
        mobile_deep_link: invoice.mobile_deep_link,
        simulate: config.allowDemoPay,
        chains: config.chains.map((chain) => ({
          key: chain.key,
          chainId: chain.chainId,
          name: chain.name,
          usdc: chain.usdc,
          explorer: chain.explorer,
        })),
      },
    })
  })

  // ── Demo payment (test mode only) ─────────────────────────────────────────
  app.post('/v1/dev/pay', async (c) => {
    if (!config.allowDemoPay) throw notFound('Demo payments are disabled')
    const { invoice } = await sessionFromToken(c)
    if (invoice.status !== 'open') throw badRequest('INVOICE_NOT_OPEN', `Invoice is ${invoice.status}`)
    const body = await readJson(c)
    const chainId = typeof body.chain_id === 'number' ? body.chain_id : config.hub.chainId
    const chain = config.chains.find((entry) => entry.chainId === chainId) ?? (typeof body.chain_key === 'string'
      ? config.chains.find((entry) => entry.key === body.chain_key)
      : undefined)
    if (!chain) throw badRequest('UNKNOWN_CHAIN', `Unknown or inactive chain ${chainId}`)

    const amount = toMicro(invoice.amount_micro) - toMicro(invoice.amount_paid_micro)
    if (amount <= 0n) throw badRequest('NOTHING_DUE', 'Invoice already paid')
    await simulatePayment(invoice.id, chain.chainId, amount)
    return c.json({ ok: true, invoice_id: invoice.id, chain_id: chain.chainId, amount_micro: amount.toString() })
  })

  // ── Webhook management (secret key) ───────────────────────────────────────
  app.post('/v1/webhooks/endpoints', async (c) => {
    await requireKey(c, ['secret'])
    const body = await readJson(c)
    const url = optString(body.url, 'url', 2048)
    if (!url) throw badRequest('MISSING_URL', 'url is required')
    const secret = optString(body.secret, 'secret', 256)
    try {
      const endpoint = await createEndpoint(url, secret)
      return c.json({ endpoint }, 201)
    } catch (error) {
      if (error instanceof WebhookUrlError) throw badRequest('INVALID_WEBHOOK_URL', error.message)
      throw error
    }
  })

  app.get('/v1/webhooks/endpoints', async (c) => {
    await requireKey(c, ['secret'])
    return c.json({ data: await listEndpoints() })
  })

  app.get('/v1/webhooks/deliveries', async (c) => {
    await requireKey(c, ['secret'])
    const limit = parseLimit(c.req.query('limit'))
    return c.json({ data: await listDeliveries(limit) })
  })

  app.post('/v1/webhooks/test', async (c) => {
    await requireKey(c, ['secret'])
    const eventId = await emitEvent('webhook.test', null, { message: 'Test event from arcusdc-wallet', sent_at: new Date().toISOString() })
    return c.json({ ok: true, event_id: eventId })
  })

  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404))

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status as 400)
    }
    console.error('[api] unhandled error', err)
    return c.json({ error: { code: 'INTERNAL', message: 'Internal server error' } }, 500)
  })

  return app
}
