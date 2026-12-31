import { useTranslation } from 'react-i18next'
import { CONDITIONS } from '@/api/types'
import { Badge } from '@/components/ui'
import { titleCase } from '@/lib/utils'

/**
 * Phase 13 FE-I2 — the assignment screens' own enum labels.
 *
 * The shared `StatusBadge` / `ConditionBadge` in `components/ui` still print the raw server enum
 * ("Available", "POOR") in English; those files belong to no card (flagged as a hotspot by FE-I0), so
 * the assignment pages render their own badges from the `assignments` namespace instead. Unknown
 * values fall back to the raw value run through `titleCase`, so a server-side enum we have not
 * translated yet still reads as a word rather than a missing key.
 */

/** Enough of a translator for the helpers below; both `useTranslation()`'s `t` and `i18n.t` fit. */
export type TFn = (key: string, options?: any) => string

const STATUS_KEYS = ['DRAFT', 'ACTIVE', 'RETURNED', 'CLOSED', 'AVAILABLE', 'ASSIGNED', 'DISPOSED', 'IN_REPAIR', 'ON_LEAVE', 'LEFT'] as const
const TYPE_KEYS = ['PHONE', 'LAPTOP', 'PRINTER', 'SIM', 'GENERAL', 'COMPUTERS', 'MONITORS', 'MOUSE', 'KEYBOARDS', 'HEADPHONES'] as const
const ROLE_KEYS = ['PRIMARY', 'BUNDLED', 'BUNDLED_ITEM', 'ACCESSORY', 'CHARGER_CABLE', 'CHARGER_ADAPTER', 'SIM1', 'SIM2'] as const
const EVENT_KEYS = ['ASSIGNED', 'RETURNED', 'REASSIGNED', 'UPDATED', 'DISCREPANCY', 'NOTE'] as const
const SEVERITY_KEYS = ['CRITICAL', 'WARNING', 'INFO'] as const
const WA_KEYS = ['BUSINESS', 'NORMAL'] as const
const PHOTO_KEYS = ['FRONT', 'BACK', 'CONDITION'] as const
const KIND_KEYS = ['ASSET', 'ACCOUNT', 'LOST'] as const

function pick(t: TFn, group: string, known: readonly string[], value?: string | null): string {
  if (!value) return '—'
  const upper = String(value).toUpperCase()
  return known.includes(upper) ? t(`assignments:${group}.${upper}`) : titleCase(String(value))
}

export const statusLabel = (t: TFn, value?: string | null) => pick(t, 'status', STATUS_KEYS, value)
export const conditionLabel = (t: TFn, value?: string | null) => pick(t, 'condition', CONDITIONS, value)
export const typeLabel = (t: TFn, value?: string | null) => pick(t, 'type', TYPE_KEYS, value)
export const roleLabel = (t: TFn, value?: string | null) => pick(t, 'role', ROLE_KEYS, value)
export const eventLabel = (t: TFn, value?: string | null) => pick(t, 'event', EVENT_KEYS, value)
export const severityLabel = (t: TFn, value?: string | null) => pick(t, 'severity', SEVERITY_KEYS, value)
export const waVariantLabel = (t: TFn, value?: string | null) => pick(t, 'waVariant', WA_KEYS, value)
export const photoTypeLabel = (t: TFn, value?: string | null) => pick(t, 'photoType', PHOTO_KEYS, value)
export const unreturnedKindLabel = (t: TFn, value?: string | null) => pick(t, 'unreturnedKind', KIND_KEYS, value)

/**
 * The return comparison table's rows come from the server (`fieldKey` + an English `label`). The keys
 * are stable, so the label is read from our own strings; an unknown key keeps the server label.
 */
export function comparisonLabel(t: TFn, fieldKey: string, fallback: string): string {
  const wa = /^wa([12])(\w+)$/.exec(fieldKey)
  if (wa) {
    const which = Number(wa[1])
    switch (wa[2]) {
      case 'ChatNormalCount': return t('assignments:field.chatsNormal', { which })
      case 'ChatArchivedCount': return t('assignments:field.chatsArchived', { which })
      case 'BackupDate': return t('assignments:field.backupDate', { which })
      case 'BackupUsedGB': return t('assignments:field.backupUsedGbWhich', { which })
      case 'BackupTotalGB': return t('assignments:field.backupTotalGbWhich', { which })
      case 'BackupEmail': return t('assignments:field.backupEmail', { which })
      case 'PhoneNumber': return t('assignments:field.whatsappNumber', { which })
      case 'Business': return t('assignments:field.whatsappType', { which })
      case 'AppVariant': return t('assignments:field.appVariant', { which })
      default: return fallback
    }
  }
  switch (fieldKey) {
    case 'condition': return t('common:condition')
    case 'sim1Number': return t('assignments:field.sim', { which: 1 })
    case 'sim2Number': return t('assignments:field.sim', { which: 2 })
    case 'bitrixAccountId': return t('assignments:field.bitrixAccount')
    case 'chargerCableAssetId': return t('assignments:field.chargerCable')
    case 'chargerAdapterAssetId': return t('assignments:field.chargerAdapter')
    default: return fallback
  }
}

/** A comparison value: enum values (GOOD, POOR…) and booleans are translated, everything else as sent. */
export function comparisonValue(t: TFn, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'boolean') return value ? t('common:yes') : t('common:no')
  const s = String(value)
  if (s === 'BUSINESS' || s === 'NORMAL') return s === 'BUSINESS' ? t('assignments:field.variantBusiness') : t('assignments:field.variantNormal')
  return (CONDITIONS as readonly string[]).includes(s.toUpperCase()) ? conditionLabel(t, s) : s
}

/**
 * Dates on the PRINTED documents (handover receipt, return receipt, sticker).
 *
 * Phase 13 rule: the printed sheets do not change — they keep the exact bilingual Turkish+English
 * wording, so their dates keep the format they had before the app was translated (`fmtDate` now
 * follows the active language, which must not leak onto paper).
 */
export function printDate(v?: string | null, withTime = false): string {
  if (!v) return '—'
  const d = new Date(v)
  if (Number.isNaN(d.getTime())) return String(v)
  return d.toLocaleString('en-GB', withTime
    ? { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { day: '2-digit', month: 'short', year: 'numeric' })
}

/* Badges — same tones as the shared ui badges, translated text. */
const conditionTone: Record<string, 'green' | 'amber' | 'red' | 'slate'> = {
  NEW: 'green', GOOD: 'green', FAIR: 'amber', POOR: 'amber', DAMAGED: 'red', DISPOSED: 'slate',
}
const statusTone: Record<string, 'green' | 'blue' | 'violet' | 'amber' | 'slate'> = {
  AVAILABLE: 'green', ACTIVE: 'green', ASSIGNED: 'blue', RETURNED: 'violet', DISPOSED: 'slate',
  IN_REPAIR: 'amber', ON_LEAVE: 'amber', LEFT: 'slate', DRAFT: 'slate', CLOSED: 'slate',
}

export function AssignmentStatus({ value }: { value?: string | null }) {
  const { t } = useTranslation('assignments')
  if (!value) return null
  return <Badge tone={statusTone[value.toUpperCase()] ?? 'slate'}>{statusLabel(t, value)}</Badge>
}

export function AssignmentCondition({ value }: { value?: string | null }) {
  const { t } = useTranslation('assignments')
  if (!value) return null
  return <Badge tone={conditionTone[value.toUpperCase()] ?? 'slate'}>{conditionLabel(t, value)}</Badge>
}
