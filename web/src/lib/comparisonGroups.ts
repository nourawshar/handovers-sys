/**
 * The return comparison arrives as a flat list of field rows. Reading it as one table of ten rows in
 * database order is what made the return record "not good at all": WhatsApp 2 counts sat between the
 * SIM numbers and the charger, with nothing saying which block you were looking at.
 *
 * These groups give the page (and the printed receipt) a fixed shape: device + SIMs, then WhatsApp 1,
 * then WhatsApp 2, then accounts and chargers. A field the server adds later and that is not listed
 * here is never dropped — it lands in the trailing "other" group.
 */
export type ComparisonGroupKey = 'device' | 'wa1' | 'wa2' | 'extras' | 'other'

export const COMPARISON_GROUPS: { key: ComparisonGroupKey; fields: string[] }[] = [
  { key: 'device', fields: ['condition', 'sim1Number', 'sim2Number'] },
  {
    key: 'wa1',
    fields: [
      'wa1PhoneNumber', 'wa1Business', 'wa1AppVariant',
      'wa1ChatNormalCount', 'wa1ChatArchivedCount', 'wa1BackupDate',
      'wa1BackupUsedGB', 'wa1BackupTotalGB', 'wa1BackupEmail',
    ],
  },
  {
    key: 'wa2',
    fields: [
      'wa2PhoneNumber', 'wa2Business', 'wa2AppVariant',
      'wa2ChatNormalCount', 'wa2ChatArchivedCount', 'wa2BackupDate',
      'wa2BackupUsedGB', 'wa2BackupTotalGB', 'wa2BackupEmail',
    ],
  },
  { key: 'extras', fields: ['bitrixAccountId', 'chargerCableAssetId', 'chargerAdapterAssetId'] },
]

/** True when the value actually differs between handover and return (null / '' / undefined all "empty"). */
export function comparisonChanged(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => (v === null || v === undefined || v === '' ? null : typeof v === 'string' ? v.trim() : v)
  return norm(a) !== norm(b)
}

/** Group comparison rows, preserving the server's order inside each group. */
export function groupComparison<T extends { fieldKey: string }>(rows: T[]): { key: ComparisonGroupKey; rows: T[] }[] {
  const out: { key: ComparisonGroupKey; rows: T[] }[] = []
  const used = new Set<string>()
  for (const g of COMPARISON_GROUPS) {
    const picked = rows.filter((r) => g.fields.includes(r.fieldKey))
    if (picked.length === 0) continue
    picked.forEach((r) => used.add(r.fieldKey))
    out.push({ key: g.key, rows: picked })
  }
  const rest = rows.filter((r) => !used.has(r.fieldKey))
  if (rest.length) out.push({ key: 'other', rows: rest })
  return out
}
