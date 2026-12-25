import { describe, expect, it } from 'vitest'
import { isPhoneName, isPhoneCategory } from './phoneCategory'

/**
 * Regression tests for the "Headphones treated as phones" bug (commit 329e889):
 * a loose `/phone/i` test matched "Headphones" and handed headphone categories the IMEI /
 * phone-only fields. Run with `npm test` in web/.
 */

describe('isPhoneName', () => {
  it('accepts real phone names', () => {
    for (const name of ['Phone', 'Phones', 'phone', 'phones', 'Smartphones']) {
      expect(isPhoneName(name), `${name} should be a phone name`).toBe(true)
    }
  })

  it('rejects headphone names', () => {
    for (const name of ['Headphones', 'Headphone', 'Gaming Headset', 'headphones', 'Wireless Headphones']) {
      expect(isPhoneName(name), `${name} should not be a phone name`).toBe(false)
    }
  })

  it('rejects empty / nullish names', () => {
    expect(isPhoneName('')).toBe(false)
    expect(isPhoneName(null)).toBe(false)
    expect(isPhoneName(undefined)).toBe(false)
  })
})

describe('isPhoneCategory', () => {
  it('gives a Headphones category NO IMEI / phone-only fields', () => {
    expect(isPhoneCategory({ name: 'Headphones' })).toBe(false)
    expect(isPhoneCategory({ name: 'Headphone' })).toBe(false)
    // Nested under a non-phone parent (e.g. Accessories) still not a phone.
    expect(isPhoneCategory({ name: 'Headphones' }, { name: 'Accessories' })).toBe(false)
    expect(isPhoneCategory({ name: 'Headphone' }, { name: 'Audio' })).toBe(false)
  })

  it('gives a real Phone category the phone-only fields', () => {
    expect(isPhoneCategory({ name: 'Phone' })).toBe(true)
    expect(isPhoneCategory({ name: 'Phones' })).toBe(true)
    expect(isPhoneCategory({ name: 'Smartphones' })).toBe(true)
    // A child of Phones is phone-like (inherits the phone form).
    expect(isPhoneCategory({ name: 'iPhone 15' }, { name: 'Phones' })).toBe(true)
    expect(isPhoneCategory({ name: 'Accessories' }, { name: 'Phone' })).toBe(true)
  })

  it('excludes chargers and missing categories', () => {
    expect(isPhoneCategory({ name: 'Charger' }, { name: 'Phones' })).toBe(false)
    expect(isPhoneCategory({ name: 'Phone Charger' })).toBe(false)
    expect(isPhoneCategory(null)).toBe(false)
    expect(isPhoneCategory(undefined)).toBe(false)
  })
})
