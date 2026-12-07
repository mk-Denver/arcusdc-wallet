/**
 * API key lifecycle + authentication.
 *
 * Two key kinds:
 *   secret      - server-to-server only. Creates/reads invoices, manages webhooks.
 *   publishable - safe to ship to web/mobile. Only reads a checkout session.
 *
 * Only the SHA-256 of a key is stored. Keys are created from the hosted wallet
 * settings page (`/settings`, protected by ADMIN_PASSWORD) or supplied once via
 * SECRET_KEY / PUBLISHABLE_KEY in the environment.
 */

import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { config } from './config'
import { sql } from './db'
import { unauthorized } from './errors'
import { newId, newToken } from './ids'
import type { ApiKeyKind } from './types'

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function generateSecretKey(network: string): string {
  return `sk_${network === 'mainnet' ? 'live' : 'test'}_${newToken('')}`
}

export function generatePublishableKey(network: string): string {
  return `pk_${network === 'mainnet' ? 'live' : 'test'}_${newToken('')}`
}

export interface ApiKeyView {
  id: string
  kind: ApiKeyKind
  label: string | null
  key_prefix: string | null
  created_at: string | Date
  revoked_at: string | Date | null
}

async function upsertKey(kind: ApiKeyKind, key: string): Promise<void> {
  await sql`
    insert into api_keys (id, kind, key_hash, key_prefix, label)
    values (
      ${newId('key')}, ${kind}, ${hashToken(key)}, ${key.slice(0, 12)},
      ${kind === 'secret' ? 'bootstrap secret' : 'bootstrap publishable'}
    )
    on conflict (key_hash) do nothing
  `
}

/**
 * Insert env-provided bootstrap keys. No keys are written to disk; create them
 * from the hosted wallet settings page instead.
 */
export async function ensureBootstrapKeys(): Promise<void> {
  if (config.bootstrapSecretKey) await upsertKey('secret', config.bootstrapSecretKey)
  if (config.bootstrapPublishableKey) await upsertKey('publishable', config.bootstrapPublishableKey)
}

export async function listApiKeys(): Promise<ApiKeyView[]> {
  const rows = await sql`
    select id, kind, label, key_prefix, created_at, revoked_at
    from api_keys
    order by created_at desc
  `
  return rows as ApiKeyView[]
}

export interface CreatedApiKey {
  key: string
  apiKey: ApiKeyView
}

/** Create a key and return the plaintext exactly once. */
export async function createApiKey(kind: ApiKeyKind, label?: string): Promise<CreatedApiKey> {
  const key = kind === 'secret' ? generateSecretKey(config.network) : generatePublishableKey(config.network)
  const rows = await sql`
    insert into api_keys (id, kind, key_hash, key_prefix, label)
    values (${newId('key')}, ${kind}, ${hashToken(key)}, ${key.slice(0, 12)}, ${label ?? null})
    returning id, kind, label, key_prefix, created_at, revoked_at
  `
  return { key, apiKey: rows[0] as ApiKeyView }
}

export async function revokeApiKey(id: string): Promise<ApiKeyView | null> {
  const rows = await sql`
    update api_keys
    set revoked_at = now()
    where id = ${id} and revoked_at is null
    returning id, kind, label, key_prefix, created_at, revoked_at
  `
  return (rows[0] as ApiKeyView | undefined) ?? null
}

function extractToken(c: Context): string | null {
  const auth = c.req.header('authorization')
  if (auth?.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()
  const header = c.req.header('x-api-key')
  return header ? header.trim() : null
}

/** Authenticate the request against one of the allowed key kinds. */
export async function requireKey(c: Context, allowed: ApiKeyKind[]): Promise<{ kind: ApiKeyKind; id: string }> {
  const token = extractToken(c)
  if (!token) throw unauthorized('Provide an API key via Authorization: Bearer <key> or x-api-key')
  const rows = await sql`
    select id, kind from api_keys
    where key_hash = ${hashToken(token)} and revoked_at is null
    limit 1
  `
  const row = rows[0]
  if (!row) throw unauthorized('Invalid API key')
  const kind = row.kind as ApiKeyKind
  if (!allowed.includes(kind)) throw unauthorized(`This endpoint requires a ${allowed.join(' or ')} key`)
  return { kind, id: row.id as string }
}
