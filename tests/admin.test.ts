import { describe, expect, test } from 'bun:test'
import { configuredAdminPassword, revokeAdminSession, signAdminSession, verifyAdminSession, verifyAdminPassword } from '../server/admin'

describe('admin auth', () => {
  test('reads ADMIN_PASSWORD from the live environment', () => {
    const previous = process.env.ADMIN_PASSWORD
    process.env.ADMIN_PASSWORD = 'configured-admin'
    expect(configuredAdminPassword()).toBe('configured-admin')
    process.env.ADMIN_PASSWORD = 'short'
    expect(configuredAdminPassword()).toBeUndefined()
    if (previous === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = previous
  })

  test('verifies passwords', () => {
    expect(verifyAdminPassword('correct horse battery', 'correct horse battery')).toBe(true)
    expect(verifyAdminPassword('wrong', 'correct horse battery')).toBe(false)
    expect(verifyAdminPassword('', '')).toBe(true)
  })

  test('signs and verifies sessions', () => {
    const password = 's3cret-admin-password'
    const now = 1_700_000_000
    const token = signAdminSession(now + 60, password)
    expect(verifyAdminSession(token, password, now)).toBe(true)
    expect(verifyAdminSession(token, 'other-password', now)).toBe(false)
    expect(verifyAdminSession(token, password, now + 61)).toBe(false)
  })

  test('rejects malformed, expired, and absent tokens', () => {
    const password = 's3cret-admin-password'
    expect(verifyAdminSession(undefined, password, 1000)).toBe(false)
    expect(verifyAdminSession('', password, 1000)).toBe(false)
    expect(verifyAdminSession('v1.1000.deadbeef', password, 999)).toBe(false)
    expect(verifyAdminSession('v2.9999.abc', password, 1000)).toBe(false)
    expect(verifyAdminSession('not-a-token', password, 1000)).toBe(false)
  })

  test('expiry boundary is exclusive', () => {
    const password = 's3cret-admin-password'
    const token = signAdminSession(2000, password)
    expect(verifyAdminSession(token, password, 1999)).toBe(true)
    expect(verifyAdminSession(token, password, 2000)).toBe(false)
  })

  test('logout revokes the token', () => {
    const password = 's3cret-admin-password'
    const token = signAdminSession(Math.floor(Date.now() / 1000) + 600, password)
    expect(verifyAdminSession(token, password)).toBe(true)
    revokeAdminSession(token, password)
    expect(verifyAdminSession(token, password)).toBe(false)
  })
})
