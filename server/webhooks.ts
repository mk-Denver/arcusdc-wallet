/**
 * Webhook outbox: signed, retried, replay-protected delivery.
 *
 * Signature header: `x-arcpay-signature: t=<unix>,v1=<hex hmac_sha256>` where the
 * HMAC input is `${t}.${rawBody}`. Receivers must recompute and reject if the
 * timestamp is older than a few minutes (replay protection).
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { config } from './config'
import { sql } from './db'
import { newEventId, newId, newToken } from './ids'
import { asJson } from './json'

const MAX_ATTEMPTS = 10
const TIMEOUT_MS = 8_000

/** Validation failure for a webhook URL (maps to a 400 at the API edge). */
export class WebhookUrlError extends Error {}

/** True for loopback, private, link-local, CGNAT and unspecified addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const value = ip.toLowerCase()
    if (value === '::' || value === '::1') return true
    const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)
    if (mapped) return isPrivateAddress(mapped[1]!)
    if (value.startsWith('fc') || value.startsWith('fd')) return true // fc00::/7
    if (/^fe[89ab]/.test(value)) return true // fe80::/10
    return false
  }
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a, b] = parts as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  return false
}

/** Reject webhook URLs that could reach internal services (SSRF defense). */
export async function assertSafeWebhookUrl(raw: string): Promise<void> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new WebhookUrlError('webhook url must be an absolute URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new WebhookUrlError('webhook url must use http or https')
  if (config.webhookAllowPrivate || process.env.WEBHOOK_ALLOW_PRIVATE === 'true' || process.env.WEBHOOK_ALLOW_PRIVATE === '1') return

  const host = url.hostname
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new WebhookUrlError('webhook url points at a private or link-local address')
    return
  }

  let addresses: { address: string }[]
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    throw new WebhookUrlError(`webhook host could not be resolved: ${host}`)
  }
  if (addresses.length === 0) throw new WebhookUrlError(`webhook host did not resolve: ${host}`)
  for (const { address } of addresses) {
    if (isPrivateAddress(address)) throw new WebhookUrlError('webhook host resolves to a private or link-local address')
  }
}

export function signPayload(secret: string, timestamp: number, body: string): string {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return `t=${timestamp},v1=${digest}`
}

export function verifySignature(header: string, body: string, secret: string, toleranceSeconds = 300): boolean {
  const parts = Object.fromEntries(
    header.split(',').map((piece) => {
      const idx = piece.indexOf('=')
      return [piece.slice(0, idx), piece.slice(idx + 1)]
    }),
  )
  const timestamp = Number(parts.t)
  const provided = parts.v1
  if (!Number.isFinite(timestamp) || !provided) return false
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false
  const expected = signPayload(secret, timestamp, body)
  const a = Buffer.from(expected)
  const b = Buffer.from(`t=${timestamp},v1=${provided}`)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Create the env-configured endpoint once, if WEBHOOK_URL + WEBHOOK_SECRET are set. */
export async function ensureBootstrapEndpoint(): Promise<void> {
  if (!config.webhookUrl || !config.webhookSecret) return
  await assertSafeWebhookUrl(config.webhookUrl)
  const existing = await sql`select id from webhook_endpoints where url = ${config.webhookUrl} limit 1`
  if (existing.length > 0) return
  await sql`
    insert into webhook_endpoints (id, url, secret, enabled)
    values (${newId('wh')}, ${config.webhookUrl}, ${config.webhookSecret}, true)
  `
}

export async function createEndpoint(url: string, secret?: string) {
  await assertSafeWebhookUrl(url)
  const s = secret ?? newToken('whsec_')
  const id = newId('wh')
  await sql`insert into webhook_endpoints (id, url, secret, enabled) values (${id}, ${url}, ${s}, true)`
  return { id, url, secret: s, enabled: true }
}

export async function listEndpoints() {
  return sql`select id, url, enabled, created_at from webhook_endpoints order by created_at desc`
}

export async function listDeliveries(limit = 50) {
  const numeric = Number(limit)
  const capped = Number.isFinite(numeric) ? Math.min(Math.max(Math.trunc(numeric), 1), 200) : 50
  return sql`
    select id, event_id, event_type, status, attempts, last_http_status, last_error, next_attempt_at, created_at, delivered_at
    from webhook_deliveries order by created_at desc limit ${capped}
  `
}

/**
 * Record an event and enqueue one delivery per enabled endpoint.
 * Returns the event id (or null when no endpoints exist).
 */
export async function emitEvent(
  type: string,
  objectId: string | null,
  data: Record<string, unknown>,
  db: typeof sql = sql,
): Promise<string> {
  const eventId = newEventId()
  const createdAt = new Date().toISOString()
  const payload = { id: eventId, type, object: objectId, created_at: createdAt, data }

  await db`insert into events (id, type, object_id, payload) values (${eventId}, ${type}, ${objectId}, ${JSON.stringify(payload)}::jsonb)`

  const endpoints = await db`select id from webhook_endpoints where enabled = true`
  for (const endpoint of endpoints) {
    await db`
      insert into webhook_deliveries (id, endpoint_id, event_id, event_type, payload, status, attempts, next_attempt_at)
      values (${newId('whd')}, ${endpoint.id}, ${eventId}, ${type}, ${JSON.stringify(payload)}::jsonb, 'pending', 0, now())
    `
  }
  return eventId
}

/** Attempt one round of due deliveries. Safe to call every few seconds from many workers. */
export async function deliverDue(limit = 25): Promise<number> {
  // Recover rows whose worker died mid-send (lease is set on claim below).
  await sql`update webhook_deliveries set status = 'pending' where status = 'sending' and next_attempt_at <= now()`

  // Atomically claim a batch; concurrent workers skip locked rows.
  const due = await sql`
    with claimed as (
      select id from webhook_deliveries
      where status = 'pending' and next_attempt_at <= now()
      order by next_attempt_at
      limit ${limit}
      for update skip locked
    )
    update webhook_deliveries d
    set status = 'sending', attempts = d.attempts + 1, next_attempt_at = now() + interval '2 minutes'
    from webhook_endpoints e, claimed c
    where d.id = c.id and d.endpoint_id = e.id
    returning d.id, d.payload, d.event_id, d.attempts, e.url, e.secret
  `

  let delivered = 0
  for (const row of due) {
    const body = JSON.stringify(asJson(row.payload, {}))
    const signature = signPayload(row.secret, Math.floor(Date.now() / 1000), body)
    const attempts = Number(row.attempts)
    let ok = false
    let status: number | null = null
    let error: string | null = null
    try {
      await assertSafeWebhookUrl(row.url)
      const res = await fetch(row.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-arcpay-signature': signature,
          'x-arcpay-event-id': row.event_id,
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      status = res.status
      ok = res.ok
      if (!ok) error = `HTTP ${status}`
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }

    if (ok) {
      delivered += 1
      await sql`
        update webhook_deliveries
        set status = 'delivered', last_http_status = ${status},
            last_error = null, delivered_at = now()
        where id = ${row.id}
      `
    } else if (attempts >= MAX_ATTEMPTS) {
      await sql`
        update webhook_deliveries
        set status = 'failed', last_http_status = ${status}, last_error = ${error}
        where id = ${row.id}
      `
    } else {
      const backoffMs = Math.min(2 ** attempts * 1_000, 3_600_000)
      await sql`
        update webhook_deliveries
        set status = 'pending', last_http_status = ${status}, last_error = ${error},
            next_attempt_at = now() + (${backoffMs} * interval '1 millisecond')
        where id = ${row.id}
      `
    }
  }
  return delivered
}
