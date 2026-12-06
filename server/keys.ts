/**
 * API key lifecycle + authentication.
 *
 * Two key kinds:
 *   secret      - server-to-server only. Creates/reads invoices, manages webhooks.
 *   publishable - safe to ship to web/mobile. Only reads a checkout session.
 *
 * Only the SHA-256 of a key is stored. On first boot with no keys configured the
 * gateway generates a pair and writes it to `.data/credentials.json` (gitignored);
 * in production set SECRET_KEY / PUBLISHABLE_KEY in the environment instead.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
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

async function upsertKey(kind: ApiKeyKind, key: string): Promise<void> {
  await sql`
    insert into api_keys (id, kind, key_hash, label)
    values (${newId('key')}, ${kind}, ${hashToken(key)}, ${kind === 'secret' ? 'bootstrap secret' : 'bootstrap publishable'})
    on conflict (key_hash) do nothing
  `
}

export interface BootstrapKeys {
  generated: boolean
  secretKey?: string
  publishableKey?: string
  credentialsFile?: string
}

/** Ensure at least one secret + publishable key exists. Returns any generated plaintext keys. */
export async function ensureBootstrapKeys(): Promise<BootstrapKeys> {
  const existing = (await sql`select kind from api_keys where revoked_at is null`) as Array<{ kind: string }>
  const hasSecret = existing.some((row) => row.kind === 'secret')
  const hasPublishable = existing.some((row) => row.kind === 'publishable')

  let secretKey = config.bootstrapSecretKey
  let publishableKey = config.bootstrapPublishableKey
  let generated = false

  if (secretKey) await upsertKey('secret', secretKey)
  else if (!hasSecret) {
    secretKey = generateSecretKey(config.network)
    await upsertKey('secret', secretKey)
    generated = true
  }

  if (publishableKey) await upsertKey('publishable', publishableKey)
  else if (!hasPublishable) {
    publishableKey = generatePublishableKey(config.network)
    await upsertKey('publishable', publishableKey)
    generated = true
  }

  if (!generated) return { generated: false }

  const credentialsFile = '.data/credentials.json'
  const payload = {
    note: 'Generated once by arcusdc-wallet. Move these into SECRET_KEY / PUBLISHABLE_KEY env vars and delete this file.',
    secretKey,
    publishableKey,
  }
  try {
    mkdirSync('.data', { recursive: true })
    writeFileSync(credentialsFile, JSON.stringify(payload, null, 2))
  } catch {
    // best-effort; keys still exist in process memory
  }
  return { generated: true, secretKey, publishableKey, credentialsFile }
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
