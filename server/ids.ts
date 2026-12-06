import { randomBytes, randomUUID } from 'node:crypto'

/** Prefixed, opaque, URL-safe id: `inv_9f...`. */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}

/** High-entropy secret token: prefix + 32 url-safe random bytes. */
export function newToken(prefix: string): string {
  return prefix + randomBytes(32).toString('base64url')
}

export function newEventId(): string {
  return newId('evt')
}
