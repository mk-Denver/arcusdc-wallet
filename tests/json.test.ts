import { describe, expect, test } from 'bun:test'
import { asJson, stableStringify } from '../server/json'

describe('json helpers', () => {
  test('asJson parses strings and passes values through', () => {
    expect(asJson('{"a":1}', {})).toEqual({ a: 1 })
    expect(asJson({ a: 1 }, {})).toEqual({ a: 1 })
    expect(asJson(null, {})).toEqual({})
    expect(asJson('not-json', { fallback: true })).toEqual({ fallback: true })
  })

  test('stableStringify ignores key order', () => {
    expect(stableStringify({ b: 2, a: 1 })).toBe(stableStringify({ a: 1, b: 2 }))
    expect(stableStringify({ a: [3, { y: 2, x: 1 }] })).toBe(stableStringify({ a: [3, { x: 1, y: 2 }] }))
    expect(stableStringify({ a: 1 })).not.toBe(stableStringify({ a: 2 }))
  })
})
