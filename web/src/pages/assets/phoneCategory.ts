/**
 * Phone-category rules shared by the asset form (`assetSchema.ts`) and the regression tests.
 *
 * Kept in a dependency-free module so `node --test` can load it without the `@/` path alias.
 * `"headphones".includes("phone")` is true, so a loose `/phone/i` test used to hand headphone
 * categories the IMEI and phone-only fields — `isPhoneName` excludes `head*`.
 */

/** A name that means a phone — "Phone"/"Phones", never "Headphones". */
export const isPhoneName = (name?: string | null) => !!name && /phone/i.test(name) && !/head/i.test(name)

/** A category is phone-like when it is (or sits under) a category whose name means a phone. */
export const isPhoneCategory = (cat?: { name: string } | null, parent?: { name: string } | null) =>
  !!cat && (isPhoneName(cat.name) || isPhoneName(parent?.name)) && !/charger/i.test(cat.name)
