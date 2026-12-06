import { describe, expect, test } from 'bun:test'
import { signPayload, verifySignature } from '../server/webhooks'

const SECRET = 'whsec_test_secret'
const BODY = JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { amount: '25' } })

describe('webhook signatures', () => {
  test('accepts a valid signature', () => {
    const header = signPayload(SECRET, Math.floor(Date.now() / 1000), BODY)
    expect(verifySignature(header, BODY, SECRET)).toBe(true)
  })

  test('rejects a tampered body', () => {
    const header = signPayload(SECRET, Math.floor(Date.now() / 1000), BODY)
    expect(verifySignature(header, BODY + 'x', SECRET)).toBe(false)
  })

  test('rejects the wrong secret', () => {
    const header = signPayload(SECRET, Math.floor(Date.now() / 1000), BODY)
    expect(verifySignature(header, BODY, 'other')).toBe(false)
  })

  test('rejects a stale timestamp', () => {
    const old = Math.floor(Date.now() / 1000) - 10_000
    const header = signPayload(SECRET, old, BODY)
    expect(verifySignature(header, BODY, SECRET)).toBe(false)
  })

  test('rejects a malformed header', () => {
    expect(verifySignature('garbage', BODY, SECRET)).toBe(false)
    expect(verifySignature('', BODY, SECRET)).toBe(false)
  })
})
