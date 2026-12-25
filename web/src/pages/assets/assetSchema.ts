import { z, type ZodTypeAny } from 'zod'
import type { TFunction } from 'i18next'
import type { CategoryField } from '@/api/types'
import { CONDITIONS } from '@/api/types'

/**
 * Every message a form validation can print, in one object.
 *
 * Phase 13: the strings are no longer hardcoded English — `assetSchemaMessages(t)` builds the same
 * set from the `assets` namespace, and the form passes it in. English stays the default so the schema
 * is still usable (and typed) without a translator.
 */
export interface AssetSchemaMessages {
  /** Custom column is required — the column's own (database) label is interpolated. */
  required: (label: string) => string
  mustBeNumber: (label: string) => string
  invalidOption: (label: string) => string
  selectCategory: string
  quantityWhole: string
  imei: string
  nameRequired: string
}

export const ASSET_SCHEMA_MESSAGES_EN: AssetSchemaMessages = {
  required: (label) => `${label} is required`,
  mustBeNumber: (label) => `${label} must be a number`,
  invalidOption: (label) => `Invalid ${label}`,
  selectCategory: 'Select a category',
  quantityWhole: 'Quantity must be a whole number (0–100000)',
  imei: 'IMEI must be 14–17 digits',
  nameRequired: 'Name is required',
}

/** The translated set, from `useTranslation('assets')`. */
export function assetSchemaMessages(t: TFunction): AssetSchemaMessages {
  return {
    required: (label) => t('form.required', { label }),
    mustBeNumber: (label) => t('form.mustBeNumber', { label }),
    invalidOption: (label) => t('form.invalidOption', { label }),
    selectCategory: t('form.selectCategory'),
    quantityWhole: t('form.quantityWhole'),
    imei: t('form.imeiInvalid'),
    nameRequired: t('form.nameRequired'),
  }
}

/** Builds the per-category Zod schema for the custom-column values from the field definitions. */
export function buildCustomSchema(fields: CategoryField[], m: AssetSchemaMessages = ASSET_SCHEMA_MESSAGES_EN) {
  const shape: Record<string, ZodTypeAny> = {}
  for (const f of fields) {
    const req = m.required(f.label)
    switch (f.type) {
      case 'number': {
        const base = z.string().refine((v) => v === '' || !Number.isNaN(Number(v)), m.mustBeNumber(f.label))
        shape[f.key] = f.required ? base.refine((v) => v !== '', req) : base
        break
      }
      case 'boolean':
        shape[f.key] = z.boolean().optional()
        break
      case 'select': {
        const allowed = f.options.map((o) => o.value)
        const base = z.string().refine((v) => v === '' || allowed.length === 0 || allowed.includes(v), m.invalidOption(f.label))
        shape[f.key] = f.required ? base.refine((v) => v !== '', req) : base
        break
      }
      default: {
        const base = z.string()
        shape[f.key] = f.required ? base.trim().min(1, req) : base
      }
    }
  }
  return z.object(shape)
}

/** The shared part of the asset form. Pass a translated message set to get translated errors. */
export function buildBaseAssetSchema(m: AssetSchemaMessages = ASSET_SCHEMA_MESSAGES_EN) {
  return z.object({
    // `name` is required for non-phone categories only (enforced in the asset form's resolver,
    // mirroring how `imei` is conditionally required). Phones auto-derive their name from Make+Model.
    name: z.string().trim().max(200),
    categoryId: z.string().min(1, m.selectCategory),
    serialNumber: z.string().optional(),
    qty: z.string().refine((v) => /^\d+$/.test(v) && Number(v) <= 100000, m.quantityWhole),
    condition: z.enum(CONDITIONS),
    roomId: z.string().optional(),
    notes: z.string().optional(),
    phone: z.object({
      imei: z.string(),
      make: z.string(),
      model: z.string(),
      color: z.string(),
      storage: z.string(),
    }),
  })
}

/** English default — also the source of the form's value type. */
export const baseAssetSchema = buildBaseAssetSchema()
export type BaseAssetValues = z.infer<typeof baseAssetSchema>

/** A name that means a phone — "Phone"/"Phones", never "Headphones". `\"headphones\".includes(\"phone\")` is
 *  true, which used to hand headphone categories the IMEI and phone-only fields. */
export const isPhoneName = (name?: string | null) => !!name && /phone/i.test(name) && !/head/i.test(name)

/** A category is phone-like when it is (or sits under) a category whose name means a phone. */
export const isPhoneCategory = (cat?: { name: string } | null, parent?: { name: string } | null) =>
  !!cat && (isPhoneName(cat.name) || isPhoneName(parent?.name)) && !/charger/i.test(cat.name)

/** Server rule: IMEI = 14–17 digits. Only enforced when the category is phone-like. */
export const IMEI_RE = /^\d{14,17}$/

/** Form (string-based) → API (typed) custom field values. */
export function customToPayload(fields: CategoryField[], values: Record<string, unknown>) {
  const out: Record<string, unknown> = {}
  for (const f of fields) {
    const v = values[f.key]
    if (f.type === 'boolean') out[f.key] = !!v
    else if (v === '' || v === undefined || v === null) out[f.key] = null
    else if (f.type === 'number') out[f.key] = Number(v)
    else out[f.key] = v
  }
  return out
}

/** API → form values. */
export function customToForm(fields: CategoryField[], stored: Record<string, unknown> = {}) {
  const out: Record<string, unknown> = {}
  for (const f of fields) {
    const v = stored[f.key]
    if (f.type === 'boolean') out[f.key] = v === true || v === 'true'
    else if (f.type === 'date' && typeof v === 'string') out[f.key] = v.slice(0, 10)
    else out[f.key] = v === undefined || v === null ? '' : String(v)
  }
  return out
}
