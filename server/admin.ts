/**
 * Admin authentication for the hosted wallet settings page.
 *
 * A single operator password (ADMIN_PASSWORD) gates /settings. Successful login
 * sets an HttpOnly, SameSite=Strict cookie whose value is an HMAC-signed expiry;
 * no admin secret is stored in the database.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { config } from './config'
import { ApiError, unauthorized } from './errors'

export const ADMIN_COOKIE = 'arcpay_admin'

/**
 * Tokens invalidated by logout, keyed by token with their expiry. Process-local
 * (this gateway runs as a single instance); tokens expire anyway.
 */
const revokedSessions = new Map<string, number>()

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

/** Constant-time password check (hash first to keep buffer lengths equal). */
export function verifyAdminPassword(input: string, expected: string): boolean {
  const a = sha256(input)
  const b = sha256(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function sessionKey(password: string): Buffer {
  return sha256(`${password}:arcpay-admin-session`)
}

export function signAdminSession(expiresAtSeconds: number, password: string): string {
  const payload = `v1.${expiresAtSeconds}`
  const mac = createHmac('sha256', sessionKey(password)).update(payload).digest('base64url')
  return `${payload}.${mac}`
}

export function verifyAdminSession(
  token: string | undefined,
  password: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!token) return false
  if (revokedSessions.has(token)) return false
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return false
  const expires = Number(parts[1])
  if (!Number.isFinite(expires) || expires <= nowSeconds) return false
  const expected = createHmac('sha256', sessionKey(password)).update(`v1.${expires}`).digest()
  const provided = Buffer.from(parts[2]!, 'base64url')
  return expected.length === provided.length && timingSafeEqual(expected, provided)
}

/** Invalidate a valid session token (no-op for forged or missing tokens). */
export function revokeAdminSession(token: string | undefined, password = config.adminPassword): void {
  if (!token || !password) return
  if (!verifyAdminSession(token, password)) return
  const expires = Number(token.split('.')[1])
  const now = Math.floor(Date.now() / 1000)
  for (const [revoked, exp] of revokedSessions) {
    if (exp <= now) revokedSessions.delete(revoked)
  }
  revokedSessions.set(token, expires)
}

/** Prefer the live env value so tests can enable admin after config load. */
export function configuredAdminPassword(): string | undefined {
  const value = process.env.ADMIN_PASSWORD || config.adminPassword
  if (!value || value.length < 8) return undefined
  return value
}

export function adminEnabled(): boolean {
  return Boolean(configuredAdminPassword())
}

export function isAdminRequest(c: Context): boolean {
  const password = configuredAdminPassword()
  if (!password) return false
  return verifyAdminSession(getCookie(c, ADMIN_COOKIE), password)
}

export function requireAdmin(c: Context): void {
  if (!configuredAdminPassword()) throw new ApiError(503, 'ADMIN_DISABLED', 'Set ADMIN_PASSWORD to enable wallet settings')
  if (!isAdminRequest(c)) throw unauthorized('Admin login required')
}

export function setAdminCookie(c: Context): void {
  const password = configuredAdminPassword()
  if (!password) throw new ApiError(503, 'ADMIN_DISABLED', 'Set ADMIN_PASSWORD to enable wallet settings')
  const expires = Math.floor(Date.now() / 1000) + config.adminSessionSeconds
  setCookie(c, ADMIN_COOKIE, signAdminSession(expires, password), {
    httpOnly: true,
    sameSite: 'Strict',
    path: '/',
    maxAge: config.adminSessionSeconds,
    secure: config.publicBaseUrl.startsWith('https://'),
  })
}

export function clearAdminSession(c: Context): void {
  revokeAdminSession(getCookie(c, ADMIN_COOKIE), configuredAdminPassword())
  deleteCookie(c, ADMIN_COOKIE, { path: '/' })
}

/** Defense in depth against CSRF; the session cookie is already SameSite=Strict. */
export function assertSameOrigin(c: Context): void {
  const origin = c.req.header('origin')
  if (!origin) return
  let requestOrigin: string | null = null
  let configuredOrigin: string | null = null
  try {
    requestOrigin = new URL(c.req.url).origin
  } catch {
    /* ignore */
  }
  try {
    configuredOrigin = new URL(config.publicBaseUrl).origin
  } catch {
    /* ignore */
  }
  if (origin !== requestOrigin && origin !== configuredOrigin) {
    throw new ApiError(403, 'BAD_ORIGIN', 'Cross-origin admin request rejected')
  }
}
