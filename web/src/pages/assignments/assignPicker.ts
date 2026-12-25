/**
 * Pure helpers behind the Generic Assign asset picker (`GenericAssignPage.tsx`).
 *
 * Kept free of React/API imports so `node --test` can exercise them directly (regression tests for
 * the "Headphones treated as phones" bug, commit 329e889).
 */

export interface PickerCategory {
  id: string
  name: string
  parentId?: string | null
}

/** A root category that IS the phones category — "Phone"/"Phones", never "Headphones". */
export const isPhoneRoot = (n: string) => /^phones?$/i.test(n.trim())
/** A root category that IS the SIM cards category — "SIM", "SIM Card", "SIM Cards", "SIM-Cards". */
export const isSimRoot = (n: string) => /^sim(\s|-)?(cards?)?$/i.test(n.trim())

/**
 * Ids of the phones category subtree (the "Phone"/"Phones" root and its direct children).
 *
 * `isPhoneRoot`, not /phone/i: "Headphones" contains "phone" and sorts before "Phones", so the loose
 * regex picked Headphones as the phone root and filtered every headphone out of the picker.
 */
export function phoneCategoryIds(cats: PickerCategory[]): Set<string> {
  const root = cats.find((x) => !x.parentId && isPhoneRoot(x.name))
  if (!root) return new Set<string>()
  return new Set(cats.filter((x) => x.parentId === root.id || x.id === root.id).map((x) => x.id))
}

/**
 * Resolve the category for the chosen asset type (LAPTOP→"Laptops", PRINTER→"Printers",
 * SIM→"SIM Cards", COMPUTERS→"Computers", MONITORS→"Monitors", HEADPHONES→"Headphones", …).
 * GENERAL and an empty type have no category filter (all non-phone assets).
 *
 * Tolerant of singular/plural and nested categories: an exact/singular/plural/prefix match on a root
 * category wins; otherwise the first nested category with a matching name is used.
 */
export function resolveTypeCategoryId(cats: PickerCategory[], type: string | null | undefined): string | undefined {
  if (!type || type === 'GENERAL') return undefined
  const want = type.toLowerCase()
  const singular = want.endsWith('s') ? want.slice(0, -1) : want
  const matches = (name: string) => {
    const n = name.trim().toLowerCase()
    return n === want || n === singular || n === `${singular}s` || n.startsWith(singular)
  }
  const root = cats.find((x) => !x.parentId && matches(x.name))
  if (root) return root.id
  return cats.find((x) => x.parentId && matches(x.name))?.id
}

/** Available assets minus any belonging to the phones subtree (phones go through /phones/assign). */
export function filterPickerCandidates<T extends { categoryId: string }>(assets: T[], phoneIds: Set<string>): T[] {
  return assets.filter((a) => !phoneIds.has(a.categoryId))
}
