import { describe, expect, it } from 'vitest'
import {
  filterPickerCandidates,
  isPhoneRoot,
  isSimRoot,
  phoneCategoryIds,
  resolveTypeCategoryId,
  type PickerCategory,
} from './assignPicker'

/**
 * Regression tests for commit 329e889 — the assign-other-assets picker treated "Headphones" as the
 * phones category ("Headphones" contains "phone" and sorts before "Phones") and filtered every
 * headphone out of its candidate list. Run with `npm test` in web/.
 */

describe('isPhoneRoot', () => {
  it('accepts Phone / Phones in any case', () => {
    for (const name of ['Phone', 'Phones', 'phone', 'phones', '  Phones  ']) {
      expect(isPhoneRoot(name), `${JSON.stringify(name)} should be a phone root`).toBe(true)
    }
  })

  it('rejects Headphones, Headphone, Phone accessories and Smartphone', () => {
    for (const name of ['Headphones', 'Headphone', 'Phone accessories', 'Smartphone', 'Accessories', 'SIM Cards']) {
      expect(isPhoneRoot(name), `${JSON.stringify(name)} should not be a phone root`).toBe(false)
    }
  })
})

describe('isSimRoot', () => {
  it('accepts only SIM root names', () => {
    for (const name of ['SIM', 'SIM Card', 'SIM Cards', 'SIM-Cards', 'sim cards']) {
      expect(isSimRoot(name), `${JSON.stringify(name)} should be a SIM root`).toBe(true)
    }
    for (const name of ['Phone', 'Headphones', 'SIM tray', 'Monitors']) {
      expect(isSimRoot(name), `${JSON.stringify(name)} should not be a SIM root`).toBe(false)
    }
  })
})

// Same order the API returns: alphabetical, so Headphones comes BEFORE Phones — the exact condition
// that made `c.find(x => /phone/i.test(x.name))` resolve the phone root to Headphones.
const CATS: PickerCategory[] = [
  { id: 'cat-headphones', name: 'Headphones', parentId: null },
  { id: 'cat-laptops', name: 'Laptops', parentId: null },
  { id: 'cat-phone-acc', name: 'Accessories', parentId: 'cat-phones' },
  { id: 'cat-phones', name: 'Phones', parentId: null },
  { id: 'cat-sim', name: 'SIM Cards', parentId: null },
]

describe('phoneCategoryIds', () => {
  it('resolves the Phones root and its children, never Headphones', () => {
    const ids = phoneCategoryIds(CATS)
    expect(ids.has('cat-phones')).toBe(true)
    expect(ids.has('cat-phone-acc'), 'a direct child of Phones is in the phones subtree').toBe(true)
    expect(ids.has('cat-headphones'), 'Headphones must NOT be in the phones subtree').toBe(false)
    expect(ids.has('cat-laptops')).toBe(false)
    expect(ids.has('cat-sim')).toBe(false)
  })

  it('handles a singular "Phone" root and a missing root', () => {
    const singular = phoneCategoryIds([
      { id: 'cat-headphones', name: 'Headphones', parentId: null },
      { id: 'cat-phone', name: 'Phone', parentId: null },
      { id: 'cat-case', name: 'Cases', parentId: 'cat-phone' },
    ])
    expect([...singular].sort()).toEqual(['cat-case', 'cat-phone'])

    const none = phoneCategoryIds([
      { id: 'cat-headphones', name: 'Headphones', parentId: null },
      { id: 'cat-laptops', name: 'Laptops', parentId: null },
    ])
    expect(none.size).toBe(0)
  })
})

describe('resolveTypeCategoryId', () => {
  it('resolves singular and plural category names', () => {
    const categories: PickerCategory[] = [
      { id: 'c-laptop-sing', name: 'Laptop', parentId: null },
      { id: 'c-monitor-plur', name: 'Monitors', parentId: null },
      { id: 'c-sim', name: 'SIM Cards', parentId: null },
      { id: 'c-computer', name: 'Computer', parentId: null },
    ]
    // Type is plural, category singular.
    expect(resolveTypeCategoryId(categories, 'LAPTOP')).toBe('c-laptop-sing')
    expect(resolveTypeCategoryId(categories, 'COMPUTERS')).toBe('c-computer')
    // Type is plural, category plural.
    expect(resolveTypeCategoryId(categories, 'MONITORS')).toBe('c-monitor-plur')
    // Prefix match: SIM → SIM Cards.
    expect(resolveTypeCategoryId(categories, 'SIM')).toBe('c-sim')
  })

  it('resolves a singular type against the seeded plural category', () => {
    const categories: PickerCategory[] = [
      { id: 'c-laptops', name: 'Laptops', parentId: null },
      { id: 'c-printers', name: 'Printers', parentId: null },
    ]
    expect(resolveTypeCategoryId(categories, 'LAPTOP')).toBe('c-laptops')
    expect(resolveTypeCategoryId(categories, 'PRINTER')).toBe('c-printers')
    // Case-insensitive match.
    expect(resolveTypeCategoryId([{ id: 'c-keyboards', name: 'Keyboards', parentId: null }], 'KEYBOARDS')).toBe('c-keyboards')
  })

  it('resolves a nested category when no root matches', () => {
    const nested: PickerCategory[] = [
      { id: 'c-accessories', name: 'Accessories', parentId: null },
      { id: 'c-headphones-child', name: 'Headphones', parentId: 'c-accessories' },
    ]
    expect(resolveTypeCategoryId(nested, 'HEADPHONES')).toBe('c-headphones-child')
  })

  it('prefers a matching root over a nested match', () => {
    const both: PickerCategory[] = [
      { id: 'c-accessories', name: 'Accessories', parentId: null },
      { id: 'c-headphones-child', name: 'Headphones', parentId: 'c-accessories' },
      { id: 'c-headphones-root', name: 'Headphone', parentId: null },
    ]
    expect(resolveTypeCategoryId(both, 'HEADPHONES')).toBe('c-headphones-root')
  })

  it('resolves GENERAL / empty / unknown types to undefined', () => {
    const categories: PickerCategory[] = [
      { id: 'c-headphones', name: 'Headphones', parentId: null },
      { id: 'c-phones', name: 'Phones', parentId: null },
    ]
    expect(resolveTypeCategoryId(categories, 'GENERAL')).toBeUndefined()
    expect(resolveTypeCategoryId(categories, '')).toBeUndefined()
    expect(resolveTypeCategoryId(categories, undefined)).toBeUndefined()
    expect(resolveTypeCategoryId(categories, 'TABLETS')).toBeUndefined()
  })
})

describe('assign-other-assets picker', () => {
  it('returns a non-empty headphone list when headphone assets exist (regression 329e889)', () => {
    // Categories in API order (Headphones before Phones) — the regression condition.
    const categories: PickerCategory[] = [
      { id: 'cat-headphones', name: 'Headphones', parentId: null },
      { id: 'cat-laptops', name: 'Laptops', parentId: null },
      { id: 'cat-phones', name: 'Phones', parentId: null },
      { id: 'cat-phone-child', name: 'Smartphones', parentId: 'cat-phones' },
    ]
    const assets = [
      { id: 'a-head-1', name: 'Jabra Evolve 40', categoryId: 'cat-headphones' },
      { id: 'a-head-2', name: 'Logitech H390', categoryId: 'cat-headphones' },
      { id: 'a-phone-1', name: 'iPhone 15', categoryId: 'cat-phones' },
      { id: 'a-phone-2', name: 'Samsung A54', categoryId: 'cat-phone-child' },
      { id: 'a-laptop-1', name: 'Dell Latitude', categoryId: 'cat-laptops' },
    ]

    const phoneIds = phoneCategoryIds(categories)
    const typeCategoryId = resolveTypeCategoryId(categories, 'HEADPHONES')
    expect(typeCategoryId, 'HEADPHONES resolves to the Headphones category').toBe('cat-headphones')

    // The picker fetches AVAILABLE assets for the resolved category, then screens out the phones subtree.
    const fetched = assets.filter((a) => !typeCategoryId || a.categoryId === typeCategoryId)
    const candidates = filterPickerCandidates(fetched, phoneIds)
    expect(candidates.length).toBeGreaterThan(0)
    expect(candidates.map((a) => a.id).sort()).toEqual(['a-head-1', 'a-head-2'])
    expect(candidates.some((a) => a.id.startsWith('a-phone'))).toBe(false)
  })

  it('keeps phones filtered out for GENERAL while listing headphones', () => {
    const phoneIds = phoneCategoryIds(CATS)
    const assets = [
      { id: 'a-head', categoryId: 'cat-headphones' },
      { id: 'a-phone', categoryId: 'cat-phones' },
      { id: 'a-phone-acc', categoryId: 'cat-phone-acc' },
      { id: 'a-laptop', categoryId: 'cat-laptops' },
    ]
    const typeCategoryId = resolveTypeCategoryId(CATS, 'GENERAL')
    const fetched = assets.filter((a) => !typeCategoryId || a.categoryId === typeCategoryId)
    expect(filterPickerCandidates(fetched, phoneIds).map((a) => a.id).sort()).toEqual(['a-head', 'a-laptop'])
  })
})
