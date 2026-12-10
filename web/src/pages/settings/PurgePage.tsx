import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, CheckCircle2, Eye, ShieldAlert, Trash2 } from 'lucide-react'
import { useCategories, useDepartments, usePurgeApply, usePurgePreview, useRooms } from '@/api/hooks'
import type {
  PurgeApplyResult, PurgeAssetStatus, PurgeAssignmentStatus, PurgeEntity, PurgeFilter, PurgePreview,
} from '@/api/types'
import { useAuthStore } from '@/store/auth'
import { Button, Field, Input, PageHeader, SearchableSelect, Tabs } from '@/components/ui'
import { StatusLabel, useEnum } from '@/pages/assets/assetUi'
import { errorText as serverErrorText } from '@/api/client'

/**
 * Phase 15 FE-A — Settings → Clean up old data.
 *
 * The only place in the app that deletes rows for good. The screen is built around the server's two
 * endpoints and around three promises:
 *  - nothing is deleted blind: Preview always runs first, and the plan (count, sample, blocked rows
 *    with the server's reasons) is on screen before the button exists at all;
 *  - the button never appears without the typed word — it stays disabled until the box says exactly
 *    DELETE, and the word is cleared whenever a filter changes (a stale word is not consent for a
 *    different set of rows);
 *  - the backup warning is permanent, not a one-time modal: it sits above the filters with the link
 *    to Settings → Backup.
 *
 * The blocked rows are computed by the server from the non-status filters on purpose, so an ACTIVE
 * handover inside the date range is reported here even though the status switch only offers
 * RETURNED / CLOSED — that is how a live row says "you cannot delete me".
 */

const ASSIGNMENT_STATUSES: PurgeAssignmentStatus[] = ['RETURNED', 'CLOSED']
const ASSET_STATUSES: PurgeAssetStatus[] = ['AVAILABLE', 'DISPOSED']

/** `YYYY-MM-DD` for "N months before today", in the browser's own calendar (never UTC-shifted). */
function monthsAgo(months: number): string {
  const d = new Date()
  d.setMonth(d.getMonth() - months)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** The date input's `YYYY-MM-DD` → the ISO instant the server parses (midnight UTC of that day). */
const asIso = (day: string) => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? `${day}T00:00:00.000Z` : day)

/** Any thrown value → its sentence in the user's language (Phase 15), else the page's own fallback. */
const errorText = (err: unknown, fallback: string) => (err ? serverErrorText(err) : fallback)

/** One translated checkbox group (used for the two status filters). */
function CheckGroup({ label, options, values, onChange, disabled }: {
  label: string
  options: { value: string; label: string }[]
  values: string[]
  onChange: (values: string[]) => void
  disabled?: boolean
}) {
  return (
    <div>
      <p className="label">{label}</p>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {options.map((o) => (
          <label key={o.value} className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300 accent-brand-600"
              checked={values.includes(o.value)}
              disabled={disabled}
              onChange={(e) =>
                onChange(e.target.checked ? [...values, o.value] : values.filter((v) => v !== o.value))}
            />
            {o.label}
          </label>
        ))}
      </div>
    </div>
  )
}

function PurgeScreen() {
  const { t } = useTranslation(['bulk', 'common'])
  const enumText = useEnum()
  const rooms = useRooms()
  const departments = useDepartments()
  const categories = useCategories()
  const previewMut = usePurgePreview()
  const applyMut = usePurgeApply()

  const [entity, setEntity] = useState<PurgeEntity>('assignments')
  const [olderThan, setOlderThan] = useState(() => monthsAgo(6))
  const [assignmentStatus, setAssignmentStatus] = useState<string[]>([...ASSIGNMENT_STATUSES])
  const [assetStatus, setAssetStatus] = useState<string[]>([...ASSET_STATUSES])
  const [roomId, setRoomId] = useState('')
  const [departmentId, setDepartmentId] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [neverAssigned, setNeverAssigned] = useState(false)

  const [preview, setPreview] = useState<PurgePreview | null>(null)
  const [typed, setTyped] = useState('')
  const [done, setDone] = useState<PurgeApplyResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const filter = useMemo<PurgeFilter>(() => {
    const older = olderThan ? { olderThan: asIso(olderThan) } : {}
    if (entity === 'assignments') {
      return {
        ...(assignmentStatus.length ? { status: assignmentStatus as PurgeAssignmentStatus[] } : {}),
        ...older,
        ...(roomId ? { roomId } : {}),
        ...(departmentId ? { departmentTeamId: departmentId } : {}),
      }
    }
    return {
      ...(assetStatus.length ? { status: assetStatus as PurgeAssetStatus[] } : {}),
      ...older,
      ...(categoryId ? { categoryId } : {}),
      ...(neverAssigned ? { neverAssigned: true } : {}),
    }
  }, [entity, assignmentStatus, assetStatus, olderThan, roomId, departmentId, categoryId, neverAssigned])

  // Any change to what would be deleted drops the old plan AND the typed word: the previous
  // confirmation must never unlock a different (wider) set of rows.
  const signature = JSON.stringify(filter)
  useEffect(() => {
    setPreview(null)
    setDone(null)
    setTyped('')
    setError(null)
  }, [signature])

  const busy = previewMut.isPending || applyMut.isPending

  const runPreview = async () => {
    setError(null)
    setDone(null)
    setTyped('')
    try {
      setPreview(await previewMut.mutateAsync({ entity, filter }))
    } catch (err) {
      setPreview(null)
      setError(errorText(err, t('purge.preview.failed')))
    }
  }

  const runApply = async () => {
    setError(null)
    try {
      const result = await applyMut.mutateAsync({ entity, filter, confirm: typed })
      setPreview(null)
      setDone(result)
      setTyped('')
    } catch (err) {
      setError(errorText(err, t('purge.confirm.failed')))
    }
  }

  const assignmentStatusOptions = ASSIGNMENT_STATUSES.map((s) => ({ value: s, label: enumText('status', s) }))
  const assetStatusOptions = ASSET_STATUSES.map((s) => ({ value: s, label: enumText('status', s) }))
  const willDelete = preview?.willDelete ?? 0
  const canApply = !!preview && willDelete > 0 && typed === 'DELETE' && !busy
  const mismatch = typed.length > 0 && typed !== 'DELETE'

  return (
    <>
      <PageHeader title={t('purge.title')} subtitle={t('purge.subtitle')} />

      {/* Permanent, always above the controls: the same sentence whether or not a preview exists. */}
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        <ShieldAlert className="h-4 w-4 shrink-0" />
        <span>{t('purge.banner.text')}</span>
        <Link to="/settings/backup" className="font-semibold underline underline-offset-2 hover:text-amber-950">
          {t('purge.banner.link')}
        </Link>
      </div>

      <Tabs<PurgeEntity>
        tabs={[
          { id: 'assignments', label: t('purge.tabs.assignments') },
          { id: 'assets', label: t('purge.tabs.assets') },
        ]}
        value={entity}
        onChange={setEntity}
      />

      <section className="card mb-4 p-4">
        <p className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{t('purge.filters.title')}</p>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label={t('purge.filters.olderThan')} hint={t('purge.filters.olderThanHint')}>
            <Input
              type="date"
              value={olderThan}
              onChange={(e) => setOlderThan(e.target.value)}
              disabled={busy}
              aria-label={t('purge.filters.olderThan')}
            />
          </Field>

          <div className="sm:col-span-2 lg:col-span-1">
            {entity === 'assignments' ? (
              <CheckGroup
                label={t('purge.filters.status')}
                options={assignmentStatusOptions}
                values={assignmentStatus}
                onChange={setAssignmentStatus}
                disabled={busy}
              />
            ) : (
              <CheckGroup
                label={t('purge.filters.status')}
                options={assetStatusOptions}
                values={assetStatus}
                onChange={setAssetStatus}
                disabled={busy}
              />
            )}
            <p className="mt-1 text-xs text-slate-500">{t('purge.filters.statusHint')}</p>
          </div>

          {entity === 'assignments' ? (
            <>
              <Field label={t('purge.filters.room')}>
                <SearchableSelect
                  options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))}
                  value={roomId}
                  onChange={setRoomId}
                  placeholder={t('common:searchPlaceholder')}
                  selectPlaceholder={t('purge.filters.anyRoom')}
                  notFound={t('common:notFound')}
                  disabled={busy}
                />
              </Field>
              <Field label={t('purge.filters.department')}>
                <SearchableSelect
                  options={(departments.data ?? []).map((d) => ({ value: d.id, label: d.name }))}
                  value={departmentId}
                  onChange={setDepartmentId}
                  placeholder={t('common:searchPlaceholder')}
                  selectPlaceholder={t('purge.filters.anyDepartment')}
                  notFound={t('common:notFound')}
                  disabled={busy}
                />
              </Field>
            </>
          ) : (
            <>
              <Field label={t('purge.filters.category')}>
                <SearchableSelect
                  options={(categories.data ?? []).map((c) => ({
                    value: c.id,
                    label: `${c.parentId ? '— ' : ''}${c.name}`,
                  }))}
                  value={categoryId}
                  onChange={setCategoryId}
                  placeholder={t('common:searchPlaceholder')}
                  selectPlaceholder={t('purge.filters.anyCategory')}
                  notFound={t('common:notFound')}
                  disabled={busy}
                />
              </Field>
              <div className="flex items-end pb-2">
                <label className="flex items-center gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                    checked={neverAssigned}
                    disabled={busy}
                    onChange={(e) => setNeverAssigned(e.target.checked)}
                  />
                  {t('purge.filters.neverAssigned')}
                </label>
              </div>
            </>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button onClick={runPreview} loading={previewMut.isPending} disabled={applyMut.isPending}>
            <Eye className="h-4 w-4" /> {t('purge.filters.preview')}
          </Button>
          <Link
            to={entity === 'assets' ? '/assets' : '/assignments'}
            className="text-xs font-medium text-slate-500 underline-offset-2 hover:underline"
          >
            {t('purge.filters.openList')}
          </Link>
        </div>
      </section>

      {error && (
        <div className="mb-4 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {done && (
        <section className="card mb-4 border-emerald-200 p-4">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
            <div className="space-y-1 text-sm text-slate-800">
              <p className="font-semibold text-slate-900">{t('purge.done.title')}</p>
              <p>{t('purge.done.deleted', { count: done.deleted })}</p>
              <p>{t('purge.done.blocked', { count: done.blocked })}</p>
              <p className="text-xs text-slate-500">{t('purge.done.refreshNote')}</p>
            </div>
          </div>
        </section>
      )}

      {preview && (
        <section className="space-y-4">
          {/* The plan. Red, because this is the number of rows that stop existing. */}
          <div className="rounded-xl border-2 border-red-300 bg-red-50 px-4 py-3">
            <p className="text-sm font-semibold text-red-900" data-testid="purge-will-delete">
              {preview.willDelete > 0
                ? t(entity === 'assignments' ? 'purge.preview.deletesAssignments' : 'purge.preview.deletesAssets', {
                    count: preview.willDelete,
                  })
                : t(entity === 'assignments' ? 'purge.preview.nothingAssignments' : 'purge.preview.nothingAssets')}
            </p>
            {preview.sample.length > 0 && (
              <>
                <p className="mt-2 text-[11px] font-semibold uppercase tracking-wide text-red-800">
                  {t('purge.preview.sampleTitle')}
                </p>
                <ul className="mt-1 flex flex-wrap gap-1.5">
                  {preview.sample.map((label) => (
                    <li key={label} className="rounded bg-white px-1.5 py-0.5 font-mono text-xs text-red-900 ring-1 ring-red-200" dir="auto">
                      {label}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <p className="mt-2 text-xs text-red-800">{t('purge.preview.staleNote')}</p>
          </div>

          {/* What the guardrails keep, with the server's own reason. */}
          <div className="overflow-hidden rounded-xl border border-amber-200 bg-amber-50">
            <div className="border-b border-amber-200 px-4 py-2.5">
              <p className="text-sm font-semibold text-amber-900">
                {t('purge.blocked.title', { count: preview.blockedTotal })}
              </p>
              <p className="text-xs text-amber-800">
                {preview.blockedTotal > 0 ? t('purge.blocked.hint') : t('purge.blocked.none')}
              </p>
            </div>
            {preview.blocked.length > 0 && (
              <ul className="divide-y divide-amber-200">
                {preview.blocked.map((row) => (
                  <li key={row.id} className="px-4 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-amber-950" dir="auto">{row.label}</span>
                      <StatusLabel value={row.status} />
                    </div>
                    <p className="mt-0.5 text-xs text-amber-800">{row.reason}</p>
                  </li>
                ))}
              </ul>
            )}
            {preview.blockedTotal > preview.blocked.length && (
              <p className="border-t border-amber-200 px-4 py-2 text-xs text-amber-800">
                {t('purge.blocked.moreRows', { shown: preview.blocked.length, total: preview.blockedTotal })}
              </p>
            )}
          </div>

          {/* The confirmation: a typed word, not a dialog someone clicks through. */}
          <div className="card p-4">
            <Field label={t('purge.confirm.label')} hint={t('purge.confirm.hint')}>
              <Input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={t('purge.confirm.placeholder')}
                disabled={busy || willDelete === 0}
                className="max-w-xs font-mono"
                dir="ltr"
                autoComplete="off"
                spellCheck={false}
                invalid={mismatch}
                aria-label={t('purge.confirm.label')}
              />
            </Field>
            {mismatch && <p className="mt-2 text-xs text-red-600">{t('purge.confirm.typedWrong')}</p>}
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button variant="danger" onClick={runApply} loading={applyMut.isPending} disabled={!canApply}>
                <Trash2 className="h-4 w-4" /> {t('purge.confirm.deleteButton')}
              </Button>
              {willDelete === 0 && <span className="text-xs text-slate-500">{t('purge.confirm.nothing')}</span>}
            </div>
          </div>
        </section>
      )}
    </>
  )
}

export default function PurgePage() {
  const { t } = useTranslation(['bulk', 'common'])
  const user = useAuthStore((s) => s.user)

  // A purge is strictly ADMIN (the server says 403 FORBIDDEN too) — the page explains it instead of
  // redirecting, exactly like Settings → Backup and Settings → Import.
  if (user?.role !== 'ADMIN') {
    return (
      <>
        <PageHeader title={t('purge.title')} subtitle={t('purge.subtitle')} />
        <div className="card flex items-start gap-3 px-5 py-6">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
          <div>
            <p className="text-sm font-semibold text-slate-900">{t('purge.adminOnlyTitle')}</p>
            <p className="mt-1 text-sm text-slate-600">{t('purge.adminOnlyBody')}</p>
          </div>
        </div>
      </>
    )
  }

  return <PurgeScreen />
}
