/**
 * Webhook outbox: signed, retried, replay-protected delivery.
 *
 * Signature header: `x-arcpay-signature: t=<unix>,v1=<hex hmac_sha256>` where the
 * HMAC input is `${t}.${rawBody}`. Receivers must recompute and reject if the
 * timestamp is older than a few minutes (replay protection).
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from './config'
import { sql } from './db'
import { newEventId, newId, newToken } from './ids'
import { asJson } from './json'

const MAX_ATTEMPTS = 10
const TIMEOUT_MS = 8_000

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
  const existing = await sql`select id from webhook_endpoints where url = ${config.webhookUrl} limit 1`
  if (existing.length > 0) return
  await sql`
    insert into webhook_endpoints (id, url, secret, enabled)
    values (${newId('wh')}, ${config.webhookUrl}, ${config.webhookSecret}, true)
  `
}

export async function createEndpoint(url: string, secret?: string) {
  const s = secret ?? newToken('whsec_')
  const id = newId('wh')
  await sql`insert into webhook_endpoints (id, url, secret, enabled) values (${id}, ${url}, ${s}, true)`
  return { id, url, secret: s, enabled: true }
}

/**
 * Record an event and enqueue one delivery per enabled endpoint.
 * Returns the event id (or null when no endpoints exist).
 */
export async function emitEvent(type: string, objectId: string | null, data: Record<string, unknown>): Promise<string> {
  const eventId = newEventId()
  const createdAt = new Date().toISOString()
  const payload = { id: eventId, type, object: objectId, created_at: createdAt, data }

  await sql`insert into events (id, type, object_id, payload) values (${eventId}, ${type}, ${objectId}, ${JSON.stringify(payload)}::jsonb)`

  const endpoints = await sql`select id from webhook_endpoints where enabled = true`
  for (const endpoint of endpoints) {
    await sql`
      insert into webhook_deliveries (id, endpoint_id, event_id, event_type, payload, status, attempts, next_attempt_at)
      values (${newId('whd')}, ${endpoint.id}, ${eventId}, ${type}, ${JSON.stringify(payload)}::jsonb, 'pending', 0, now())
    `
  }
  return eventId
}

/** Attempt one round of due deliveries. Safe to call every few seconds. */
export async function deliverDue(limit = 25): Promise<number> {
  const due = await sql`
    select d.id, d.payload, d.event_id, d.attempts, e.url, e.secret
    from webhook_deliveries d
    join webhook_endpoints e on e.id = d.endpoint_id
    where d.status = 'pending' and d.next_attempt_at <= now()
    order by d.next_attempt_at
    limit ${limit}
  `

  let delivered = 0
  for (const row of due) {
    const body = JSON.stringify(asJson(row.payload, {}))
    const signature = signPayload(row.secret, Math.floor(Date.now() / 1000), body)
    const attempts = Number(row.attempts) + 1
    let ok = false
    let status: number | null = null
    let error: string | null = null
    try {
      const res = await fetch(row.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-arcpay-signature': signature,
          'x-arcpay-event-id': row.event_id,
        },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      status = res.status
      ok = res.ok
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }

    if (ok) {
      delivered += 1
      await sql`
        update webhook_deliveries
        set status = 'delivered', attempts = ${attempts}, last_http_status = ${status},
            last_error = null, delivered_at = now()
        where id = ${row.id}
      `
    } else if (attempts >= MAX_ATTEMPTS) {
      await sql`
        update webhook_deliveries
        set status = 'failed', attempts = ${attempts}, last_http_status = ${status}, last_error = ${error}
        where id = ${row.id}
      `
    } else {
      const backoffMs = Math.min(2 ** attempts * 1_000, 3_600_000)
      await sql`
        update webhook_deliveries
        set attempts = ${attempts}, last_http_status = ${status}, last_error = ${error},
            next_attempt_at = now() + (${backoffMs} * interval '1 millisecond')
        where id = ${row.id}
      `
    }
  }
  return delivered
}
