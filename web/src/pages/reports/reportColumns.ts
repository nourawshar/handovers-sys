import { createElement, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import type { ReportRow, ReportSlug } from '@/api/types'
import { fmtDate } from '@/lib/utils'
import { ConditionPill, StatusPill, enumLabel } from '@/pages/settings/settingsUi'

/**
 * Per-report column definitions (contract §10). `key` is the row field name (used for the export
 * header too), `header` is the humanised label, `render` produces the cell content.
 * (This file is `.ts` per the plan, so cells are built with `createElement` rather than JSX.)
 *
 * Phase 13 FE-I4: the headers and the enum cells come from the `settings` namespace, so they follow
 * the active language. `buildReportColumns(t)` is called inside the page's render, which is what
 * makes the table repaint when the language switches (no reload). Values that are data — names,
 * codes, dates — stay exactly as the server sends them.
 */
export interface ReportColumn {
  key: string
  header: string
  render: (row: ReportRow) => ReactNode
}

const dash = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v))
const date = (v: unknown) => (v ? fmtDate(String(v)) : '—')
/* Codes read left-to-right inside Arabic text, like everywhere else in the app. */
const mono = (v: unknown) => createElement('span', { className: 'code text-xs' }, dash(v))
const red = (v: unknown) => createElement('span', { className: 'font-semibold text-red-600' }, dash(v))

export function buildReportColumns(t: TFunction<'settings'>): Record<ReportSlug, ReportColumn[]> {
  const col = (key: string) => t(`reports.columns.${key}`)

  return {
    'who-has-what': [
      { key: 'employeeFullName', header: col('employeeFullName'), render: (r) => dash((r as { employeeFullName?: string }).employeeFullName) },
      { key: 'workIdentityName', header: col('workIdentityName'), render: (r) => dash((r as { workIdentityName?: string }).workIdentityName) },
      { key: 'roomCode', header: col('roomCode'), render: (r) => dash((r as { roomCode?: string }).roomCode) },
      { key: 'assetCode', header: col('assetCode'), render: (r) => mono((r as { assetCode?: string }).assetCode) },
      { key: 'assetName', header: col('assetName'), render: (r) => dash((r as { assetName?: string }).assetName) },
      { key: 'categoryName', header: col('categoryName'), render: (r) => dash((r as { categoryName?: string }).categoryName) },
      { key: 'assignmentCode', header: col('assignmentCode'), render: (r) => mono((r as { assignmentCode?: string }).assignmentCode) },
      { key: 'assignedAt', header: col('assignedAt'), render: (r) => date((r as { assignedAt?: string | null }).assignedAt) },
      { key: 'expectedReturnAt', header: col('expectedReturnAt'), render: (r) => date((r as { expectedReturnAt?: string | null }).expectedReturnAt) },
    ],
    condition: [
      { key: 'categoryName', header: col('categoryName'), render: (r) => dash((r as { categoryName?: string }).categoryName) },
      { key: 'condition', header: col('condition'), render: (r) => createElement(ConditionPill, { value: (r as { condition?: string }).condition }) },
      { key: 'count', header: col('count'), render: (r) => createElement('span', { className: 'font-semibold' }, dash((r as { count?: number }).count)) },
    ],
    'backup-staleness': [
      { key: 'assetCode', header: col('assetCode'), render: (r) => mono((r as { assetCode?: string }).assetCode) },
      { key: 'assetName', header: col('assetName'), render: (r) => dash((r as { assetName?: string }).assetName) },
      { key: 'wa1PhoneNumber', header: col('wa1PhoneNumber'), render: (r) => mono((r as { wa1PhoneNumber?: string | null }).wa1PhoneNumber) },
      { key: 'wa1BackupDate', header: col('wa1BackupDate'), render: (r) => date((r as { wa1BackupDate?: string | null }).wa1BackupDate) },
      { key: 'wa1BackupUsedGB', header: col('wa1BackupUsedGB'), render: (r) => dash((r as { wa1BackupUsedGB?: number | null }).wa1BackupUsedGB) },
      { key: 'daysSinceBackup', header: col('daysSinceBackup'), render: (r) => red((r as { daysSinceBackup?: number }).daysSinceBackup) },
      { key: 'employeeFullName', header: col('employeeFullName'), render: (r) => dash((r as { employeeFullName?: string }).employeeFullName) },
      { key: 'workIdentityName', header: col('workIdentityName'), render: (r) => dash((r as { workIdentityName?: string }).workIdentityName) },
    ],
    'outstanding-assignments': [
      { key: 'assignmentCode', header: col('assignmentCode'), render: (r) => mono((r as { assignmentCode?: string }).assignmentCode) },
      { key: 'type', header: col('type'), render: (r) => enumLabel(t, 'assignmentType', (r as { type?: string }).type) },
      { key: 'status', header: col('status'), render: (r) => createElement(StatusPill, { value: (r as { status?: string }).status }) },
      { key: 'employeeFullName', header: col('employeeFullName'), render: (r) => dash((r as { employeeFullName?: string }).employeeFullName) },
      { key: 'assetCode', header: col('assetCode'), render: (r) => mono((r as { assetCode?: string }).assetCode) },
      { key: 'assignedAt', header: col('assignedAt'), render: (r) => date((r as { assignedAt?: string | null }).assignedAt) },
      { key: 'expectedReturnAt', header: col('expectedReturnAt'), render: (r) => date((r as { expectedReturnAt?: string | null }).expectedReturnAt) },
      { key: 'daysOverdue', header: col('daysOverdue'), render: (r) => red((r as { daysOverdue?: number }).daysOverdue) },
    ],
    'room-composition': [
      { key: 'roomCode', header: col('roomCode'), render: (r) => dash((r as { roomCode?: string }).roomCode) },
      { key: 'managerFullName', header: col('managerFullName'), render: (r) => dash((r as { managerFullName?: string }).managerFullName) },
      { key: 'employeeFullName', header: col('employeeFullName'), render: (r) => dash((r as { employeeFullName?: string }).employeeFullName) },
      { key: 'workIdentityName', header: col('workIdentityName'), render: (r) => dash((r as { workIdentityName?: string }).workIdentityName) },
      {
        key: 'assignedAssetCodes',
        header: col('assignedAssetCodes'),
        render: (r) => {
          const codes = (r as { assignedAssetCodes?: string[] }).assignedAssetCodes ?? []
          return codes.length ? createElement('span', { className: 'code text-xs' }, codes.join(', ')) : '—'
        },
      },
    ],
  }
}
