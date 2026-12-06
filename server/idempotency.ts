import { createHash } from 'node:crypto'
import { conflict } from './errors'
import { sql } from './db'
import { asJson } from './json'
import type { TakeResponse } from './types'

function requestHash(method: string, path: string, body: unknown): string {
  return createHash('sha256').update(`${method}\n${path}\n${JSON.stringify(body ?? null)}`).digest('hex')
}

/**
 * Run `handler` at most once per idempotency key. A repeated request with the same
 * body returns the stored response; a different body for the same key is a 409.
 */
export async function withIdempotency(
  key: string | undefined,
  method: string,
  path: string,
  body: unknown,
  handler: () => Promise<TakeResponse>,
): Promise<TakeResponse> {
  if (!key) return handler()

  const hash = requestHash(method, path, body)
  const inserted = await sql`
    insert into idempotency_keys (key, request_hash, status_code, response, state)
    values (${key}, ${hash}, 0, '{}'::jsonb, 'processing')
    on conflict (key) do nothing
    returning key
  `

  if (inserted.length === 0) {
    // Another request owns the key. Poll briefly for it to finish instead of
    // replaying the placeholder (status 0) row.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const rows = await sql`
        select request_hash, status_code, response, state
        from idempotency_keys
        where key = ${key}
        limit 1
      `
      const row = rows[0]
      if (!row) {
        throw conflict('IDEMPOTENCY_RETRY', 'The in-flight request failed and released this idempotency key; retry the request')
      }
      if (row.request_hash !== hash) {
        throw conflict('IDEMPOTENCY_CONFLICT', 'This idempotency key was already used with a different request body')
      }
      if (row.state === 'completed') {
        return { status: Number(row.status_code), body: asJson(row.response, {}), replayed: true }
      }
      await Bun.sleep(100)
    }
    throw conflict('IDEMPOTENCY_IN_PROGRESS', 'A request with this idempotency key is still in progress; retry shortly')
  }

  try {
    const result = await handler()
    await sql`
      update idempotency_keys
      set status_code = ${result.status}, response = ${JSON.stringify(result.body)}::jsonb, state = 'completed'
      where key = ${key}
    `
    return result
  } catch (error) {
    // Release the key so the client can retry after a server-side failure.
    await sql`delete from idempotency_keys where key = ${key}`.catch(() => {})
    throw error
  }
}
