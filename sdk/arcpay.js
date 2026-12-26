/**
 * Minimal dependency-free client for arcusdc-wallet.
 *
 *   createArcPay({ baseUrl, secretKey })      // server-side: create/read invoices, webhooks
 *   getCheckoutSession({ baseUrl, token, publishableKey })  // browser/mobile: poll a checkout
 *   verifyWebhookSignature({ rawBody, header, secret })     // server-side: verify webhooks
 *
 * Works in Node 18+, Bun, browsers, and React Native (global fetch + WebCrypto).
 */

function join(baseUrl, path) {
  return String(baseUrl).replace(/\/$/, '') + path
}

async function request(baseUrl, path, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(join(baseUrl, path), {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  if (!res.ok) {
    const error = new Error((json && json.error && json.error.message) || `Request failed (${res.status})`)
    error.status = res.status
    error.code = json && json.error && json.error.code
    error.details = json && json.error && json.error.details
    throw error
  }
  return json
}

export function createArcPay({ baseUrl, secretKey }) {
  const auth = { authorization: `Bearer ${secretKey}` }

  return {
    createInvoice(input, idempotencyKey) {
      return request(baseUrl, '/v1/invoices', {
        method: 'POST',
        headers: { ...auth, ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
        body: input,
      })
    },
    getInvoice(id) {
      return request(baseUrl, `/v1/invoices/${encodeURIComponent(id)}`, { headers: auth })
    },
    listInvoices(params = {}) {
      const query = new URLSearchParams(params).toString()
      return request(baseUrl, `/v1/invoices${query ? `?${query}` : ''}`, { headers: auth })
    },
    cancelInvoice(id) {
      return request(baseUrl, `/v1/invoices/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: auth })
    },
    listPayments(invoiceId) {
      return request(baseUrl, `/v1/invoices/${encodeURIComponent(invoiceId)}/payments`, { headers: auth })
    },
    verifyPayment(params = {}) {
      const query = new URLSearchParams(params).toString()
      return request(baseUrl, `/v1/verify${query ? `?${query}` : ''}`, { headers: auth })
    },
    createWebhookEndpoint(url, secret) {
      return request(baseUrl, '/v1/webhooks/endpoints', { method: 'POST', headers: auth, body: { url, secret } })
    },
    listWebhookEndpoints() {
      return request(baseUrl, '/v1/webhooks/endpoints', { headers: auth })
    },
    listDeliveries(limit = 50) {
      return request(baseUrl, `/v1/webhooks/deliveries?limit=${limit}`, { headers: auth })
    },
    sendTestWebhook() {
      return request(baseUrl, '/v1/webhooks/test', { method: 'POST', headers: auth })
    },
  }
}

/** Read the current state of a checkout session (browser/mobile). */
export function getCheckoutSession({ baseUrl, token, publishableKey }) {
  const headers = { 'x-session-token': token }
  if (publishableKey) headers['x-publishable-key'] = publishableKey
  return request(baseUrl, '/v1/sessions/current', { headers })
}

/** Build the hosted checkout URL for a client secret (token goes in the #fragment). */
export function buildCheckoutUrl(baseUrl, clientSecret) {
  return `${String(baseUrl).replace(/\/$/, '')}/checkout#token=${encodeURIComponent(clientSecret)}`
}

function bytesToHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return bytesToHex(signature)
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false
  let out = 0
  for (let i = 0; i < a.length; i += 1) out |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return out === 0
}

/**
 * Verify an `x-arcpay-signature` header against the RAW request body.
 * Always pass the body exactly as received (before JSON parsing).
 */
export async function verifyWebhookSignature({ rawBody, header, secret, toleranceSeconds = 300 }) {
  if (!header) return false
  const parts = {}
  for (const piece of header.split(',')) {
    const idx = piece.indexOf('=')
    if (idx > 0) parts[piece.slice(0, idx)] = piece.slice(idx + 1)
  }
  const timestamp = Number(parts.t)
  if (!Number.isFinite(timestamp) || !parts.v1) return false
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false
  const expected = await hmacSha256Hex(secret, `${timestamp}.${rawBody}`)
  return safeEqual(expected, parts.v1)
}
