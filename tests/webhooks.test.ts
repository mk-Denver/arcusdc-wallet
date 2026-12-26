import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { config } from '../server/config'
import { assertSafeWebhookUrl, isPrivateAddress, signPayload, verifySignature } from '../server/webhooks'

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

describe('webhook SSRF guard', () => {
  const previousAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE
  const previousConfigAllowPrivate = config.webhookAllowPrivate

  beforeAll(() => {
    process.env.WEBHOOK_ALLOW_PRIVATE = 'false'
    config.webhookAllowPrivate = false
  })

  afterAll(() => {
    config.webhookAllowPrivate = previousConfigAllowPrivate
    if (previousAllowPrivate === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE
    else process.env.WEBHOOK_ALLOW_PRIVATE = previousAllowPrivate
  })

  test('classifies private, loopback and link-local addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1']) {
      expect(isPrivateAddress(ip)).toBe(true)
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
      expect(isPrivateAddress(ip)).toBe(false)
    }
  })

  test('rejects private webhook targets', async () => {
    await expect(assertSafeWebhookUrl('http://127.0.0.1/hook')).rejects.toThrow()
    await expect(assertSafeWebhookUrl('http://10.0.0.5/hook')).rejects.toThrow()
    await expect(assertSafeWebhookUrl('http://169.254.169.254/latest')).rejects.toThrow()
    await expect(assertSafeWebhookUrl('http://[::1]/hook')).rejects.toThrow()
  })

  test('rejects non-http schemes', async () => {
    await expect(assertSafeWebhookUrl('file:///etc/passwd')).rejects.toThrow()
  })
})
