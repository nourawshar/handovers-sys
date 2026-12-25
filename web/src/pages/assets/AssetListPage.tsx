import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, Pencil, Printer, Search, Archive, X, Download, ChevronDown, FileSpreadsheet, FileText, type LucideIcon } from 'lucide-react'
import { useAssets, useCategories, useDeleteAsset, useEmployees, useExportAssets, useRooms } from '@/api/hooks'
import { CONDITIONS, type Asset, type BulkEditResult, type ExportFormat } from '@/api/types'
import { useAuthStore } from '@/store/auth'
import { can, hasCapability } from '@/lib/permissions'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import { cn, fmtDate } from '@/lib/utils'
import { errorText } from '@/api/client'
import {
  Button, EmptyState, Input, PageHeader, SearchableSelect, Select, Spinner, TableWrap,
} from '@/components/ui'
import { ASSET_STATUSES } from '@/api/types'
import { SortTh, sortParams, useSort } from '@/components/SortHeader'
import BulkEditDialog from '@/components/BulkEditDialog'
import { AssetError, ConditionLabel, Pager, StatusLabel, enumLabel } from './assetUi'

const PAGE_SIZE = 25

/** `1` / `true` are the two spellings the API's flag query accepts; anything else is “off”. */
const isFlagOn = (v: string) => v === '1' || v === 'true'

const CONDITION_VALUES = new Set<string>(CONDITIONS)

/**
 * Phase 20 FE-20B — the dashboard's poor/damaged card links to `/assets?conditionIn=POOR,DAMAGED`. The list is a
 * comma list the route validates, and an unknown value is a 400 that names the allowed ones, so it is checked
 * against the same enum the panel's own select offers: a typo'd link lands on the plain list, never on an error.
 */
function parseConditionIn(raw: string): string[] {
  const out: string[] = []
  for (const part of raw.split(',')) {
    const value = part.trim().toUpperCase()
    if (CONDITION_VALUES.has(value) && !out.includes(value)) out.push(value)
  }
  return out
}

/**
 * Per-row archive button. Phase 17: `DELETE /assets/:id` never deletes — it archives (status → Disposed) and
 * keeps history, photos and account rows, so the affordance is Archive, not Delete. A 409 means the item is in
 * an active assignment and must be returned first; that case is reported distinctly.
 */
function ArchiveAssetButton({ asset, onMessage }: { asset: Asset; onMessage: (m: { kind: 'info' | 'warn'; text: string }) => void }) {
  const { t } = useTranslation('assets')
  const del = useDeleteAsset(asset.id)
  const handle = async () => {
    const disposed = enumLabel(t, 'status', 'DISPOSED')
    if (!window.confirm(t('delete.confirm', { name: asset.name, code: asset.code, status: disposed }))) return
    try {
      await del.mutateAsync()
      onMessage({ kind: 'info', text: t('delete.archived', { code: asset.code, status: disposed }) })
    } catch (err) {
      const status = (err as { status?: number }).status
      onMessage(status === 409
        ? { kind: 'warn', text: t('delete.blocked', { code: asset.code }) }
        : { kind: 'warn', text: t('delete.failed', { message: (err as Error).message }) })
    }
  }
  return (
    <Button size="sm" variant="ghost" className="text-slate-500 hover:bg-amber-50 hover:text-amber-700 dark:hover:bg-amber-500/15 dark:hover:text-amber-300" onClick={handle} loading={del.isPending} aria-label={t('list.deleteAria', { code: asset.code })} title={t('delete.action')}>
      <Archive className="h-4 w-4" />
    </Button>
  )
}

/**
 * Phase 25 FE-25A — "Export" sits beside "Print labels": the same list, as a file.
 *
 * Two formats behind a small menu, because one button that silently picks a format is a question the
 * user never got to answer. The control is NOT hidden for a role without `reports:export`
 * (TEAM_LEADER / CALL_CENTER_MANAGER): a feature nobody can see is a feature nobody can ask for, so it
 * is disabled and its tooltip says which roles may export — instead of a click that ends in a 403.
 *
 * The line under the button is the receipt: the row count the server wrote, or the server's own refusal
 * verbatim (past 5000 rows it asks the user to narrow the filter rather than hand back a short file).
 */
function ExportMenu({ disabled, pending, note, onPick }: {
  disabled: boolean
  pending: boolean
  note: { kind: 'info' | 'warn'; text: string } | null
  onPick: (format: ExportFormat) => void
}) {
  const { t } = useTranslation('assets')
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const pick = (format: ExportFormat) => {
    setOpen(false)
    onPick(format)
  }

  const formats: { format: ExportFormat; label: string; Icon: LucideIcon }[] = [
    { format: 'xlsx', label: t('export.xlsx'), Icon: FileSpreadsheet },
    { format: 'csv', label: t('export.csv'), Icon: FileText },
  ]

  return (
    <div ref={rootRef} className="relative flex flex-col items-end gap-1">
      {/* The tooltip lives on the wrapper: a disabled <button> still has to explain itself. */}
      <span className="inline-flex" title={disabled ? t('export.noPermission') : undefined}>
        <Button
          variant="secondary"
          disabled={disabled}
          loading={pending}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={t('export.aria')}
          title={disabled ? t('export.noPermission') : t('export.aria')}
          onClick={() => setOpen((o) => !o)}
        >
          <Download className="h-4 w-4" aria-hidden /> {t('export.button')}
          <ChevronDown className={cn('h-3.5 w-3.5 transition', open && 'rotate-180')} aria-hidden />
        </Button>
      </span>
      {open && !disabled && (
        <ul
          role="listbox"
          aria-label={t('export.menuAria')}
          className="absolute end-0 top-full z-50 mt-1 w-44 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 text-sm shadow-lg dark:border-slate-700 dark:bg-slate-800"
        >
          {formats.map(({ format, label, Icon }) => (
            <li key={format} role="option" aria-selected={false}>
              <button
                type="button"
                onClick={() => pick(format)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-start text-slate-700 transition hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden />
                {label}
              </button>
            </li>
          ))}
        </ul>
      )}
      {note && (
        <p
          data-testid="export-note"
          role="status"
          className={cn(
            'max-w-[16rem] text-end text-[11px] leading-snug',
            note.kind === 'warn' ? 'text-red-600 dark:text-red-300' : 'text-slate-500 dark:text-slate-400',
          )}
        >
          {note.text}
        </p>
      )}
    </div>
  )
}

export default function AssetListPage() {
  const { t } = useTranslation(['assets', 'common'])
  const user = useAuthStore((s) => s.user)
  const location = useLocation()
  const nav = useNavigate()
  const [banner, setBanner] = useState<{ kind: 'info' | 'warn'; text: string } | null>(null)
  useEffect(() => {
    // Carry the delete outcome banner across navigation from the asset detail page.
    const notice = (location.state as { notice?: { kind: 'info' | 'warn'; text: string } } | null)?.notice
    if (notice) {
      setBanner(notice)
      nav(location.pathname + location.search, { replace: true, state: undefined })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  /* ---------- Phase 18: one source of truth = the URL ---------- */
  // Every filter, the sort key, the order and the page live in the URL, so opening an asset and
  // pressing Back lands on the SAME filtered rows — and a filtered list can be bookmarked or shared.
  const f = useListUrlState(['q', 'categoryId', 'condition', 'conditionIn', 'status', 'roomId', 'holderId', 'missingPhoto', 'sort', 'order', 'page'])
  useScrollRestore(location.pathname)
  const { sort, order, toggle } = useSort('createdAt', 'desc')
  const categories = useCategories()
  const employees = useEmployees({ pageSize: 100 })
  const rooms = useRooms()

  const q = f.get('q')
  // The search box keeps its own state so typing never loses the caret or a character; the URL is
  // written through a 350 ms debounce.
  const [qInput, setQInput] = useState(q)
  const dq = useDebouncedValue(qInput, 350)
  // Back, a shared link or "Clear filters" changes the URL → the box follows it.
  useEffect(() => setQInput(q), [q])
  useEffect(() => {
    if (dq !== q) f.set({ q: dq, page: null })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dq])

  const categoryId = f.get('categoryId')
  const condition = f.get('condition')
  /** Phase 20 FE-20B — the two filters the dashboard's asset cards link to (`conditionIn`, `missingPhoto=1`). */
  const conditionList = parseConditionIn(f.get('conditionIn'))
  const missingPhoto = isFlagOn(f.get('missingPhoto'))
  const status = f.get('status')
  const roomId = f.get('roomId')
  const holderId = f.get('holderId')
  const page = Math.max(1, Number(f.get('page')) || 1)

  /** Any filter change goes back to page 1 in the SAME set() call; empty values leave the URL. */
  const setFilter = (patch: Record<string, string>) => f.set({ ...patch, page: null })
  const clearFilters = () => {
    setQInput('')
    f.clear()
  }

  const isImei = /^\d{6,17}$/.test(dq)
  /**
   * `conditionIn` / `missingPhoto` are Phase 20 BE-20B keys that `useAssets`'s `AssetFilters` type does not carry yet
   * (web/src/api/hooks.ts is FE-20A's file this phase). `api.get` forwards whatever it is given, and a spread — not a
   * cast — keeps the values visible here without tripping TypeScript's excess-property check on the call.
   */
  const dashboardParams: Record<string, string> = {}
  if (conditionList.length) dashboardParams.conditionIn = conditionList.join(',')
  if (missingPhoto) dashboardParams.missingPhoto = '1'
  /**
   * Phase 25 FE-25A — the list's query in ONE object. `GET /assets` and `GET /assets/export` are built
   * from the same server-side `assetWhere()`, so the file must be handed this exact set: the list adds
   * `page`/`pageSize`, the export adds `format`, and nothing else may differ — a retyped filter list
   * would be a download that does not match the screen it came from.
   */
  const listParams = {
    q: isImei ? undefined : dq || undefined,
    imei: isImei ? dq : undefined,
    categoryId: categoryId || undefined,
    condition: condition || undefined,
    status: status || undefined,
    roomId: roomId || undefined,
    // Archived assets stay out of the inventory list unless the viewer asks for Disposed.
    hideDisposed: status === 'DISPOSED' ? undefined : true,
    holderId: holderId || undefined,
    ...sortParams(sort, order),
    ...dashboardParams,
  }
  const list = useAssets({ ...listParams, page, pageSize: PAGE_SIZE }, categories.isSuccess)
  const data = list.data
  const isAdmin = can(user?.role, 'assets.edit')

  /* ---------- Phase 25 FE-25A: the list as a file ---------- */
  // Same privilege as the reports' exports (server: reports:export — ADMIN/MANAGER). A role without it
  // still sees the button, disabled, with a tooltip that says why.
  const canExport = hasCapability(user?.role, 'reports:export')
  const exportAssets = useExportAssets()
  const [exportNote, setExportNote] = useState<{ kind: 'info' | 'warn'; text: string } | null>(null)
  /**
   * The receipt belongs to ONE filter set: the moment the user changes a filter, "142 assets exported"
   * describes something else, so it is cleared rather than left to age in place.
   */
  const filterSignature = JSON.stringify(listParams)
  useEffect(() => setExportNote(null), [filterSignature])

  const runExport = async (format: ExportFormat) => {
    setExportNote(null)
    try {
      const { rows } = await exportAssets.mutateAsync({ filters: listParams, format })
      // The server states the count it wrote; the list's own total is the fallback for a server that does not.
      const count = rows ?? data?.total ?? 0
      setExportNote({ kind: 'info', text: t('export.done', { count }) })
    } catch (err) {
      // Verbatim (or translated, when the key is in `errors.json`): the 400 past 5000 rows tells the user
      // exactly which filters to narrow, so it is never replaced by a generic sentence.
      setExportNote({ kind: 'warn', text: errorText(err, t) })
    }
  }

  /* ---------- Phase 20 FE-20B: the incoming filter reads back as a removable chip ---------- */
  // The dashboard's cards land here with their filters in the URL. A filter that has no control of its own in the
  // panel is controlled by its chip — removing the chip clears the param, the same way a select's ✕ would.
  const chips: { key: string; label: string; value?: string; remove: () => void }[] = []
  const conditionText = condition ? enumLabel(t, 'condition', condition) : ''
  const conditionInText = conditionList.map((c) => enumLabel(t, 'condition', c)).join(t('list.chips.separator'))
  if (dq) chips.push({ key: 'q', label: t('common:search'), value: dq, remove: () => { setQInput(''); f.set({ q: '', page: null }) } })
  if (categoryId) chips.push({
    key: 'categoryId',
    label: t('common:category'),
    value: (categories.data ?? []).find((c) => c.id === categoryId)?.name ?? '—',
    remove: () => setFilter({ categoryId: '' }),
  })
  if (condition) chips.push({ key: 'condition', label: t('common:condition'), value: conditionText, remove: () => setFilter({ condition: '' }) })
  if (conditionList.length) chips.push({ key: 'conditionIn', label: t('common:condition'), value: conditionInText, remove: () => setFilter({ conditionIn: '' }) })
  if (status) chips.push({ key: 'status', label: t('common:status'), value: enumLabel(t, 'status', status), remove: () => setFilter({ status: '' }) })
  if (roomId) chips.push({
    key: 'roomId',
    label: t('common:room'),
    value: (rooms.data ?? []).find((r) => r.id === roomId)?.code ?? '—',
    remove: () => setFilter({ roomId: '' }),
  })
  if (holderId) chips.push({
    key: 'holderId',
    label: t('list.colHolder'),
    value: (employees.data?.items ?? []).find((e) => e.id === holderId)?.fullName ?? '—',
    remove: () => setFilter({ holderId: '' }),
  })
  if (missingPhoto) chips.push({ key: 'missingPhoto', label: t('list.photo'), value: t('list.noPhotos'), remove: () => setFilter({ missingPhoto: '' }) })

  /* ---------- Phase 11: label selection ---------- */
  // Selection is page state on purpose: opening the sheet unmounts this page, and coming back
  // (even from the browser back/bfcache, which restores state) clears it — "clear after printing".
  const [selected, setSelected] = useState<string[]>([])
  const pageIds = data?.items.map((i) => i.id) ?? []
  const allOnPageSelected = pageIds.length > 0 && pageIds.every((id) => selected.includes(id))
  const someOnPageSelected = pageIds.some((id) => selected.includes(id))
  const headBox = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (headBox.current) headBox.current.indeterminate = someOnPageSelected && !allOnPageSelected
  }, [someOnPageSelected, allOnPageSelected])

  // The label sheet drops a flag once its print dialog closes; consume it when we come back.
  useEffect(() => {
    const clearIfPrinted = () => {
      try {
        if (sessionStorage.getItem('hvs:labels-printed')) {
          sessionStorage.removeItem('hvs:labels-printed')
          setSelected([])
        }
      } catch {
        /* storage disabled — the unmount already cleared the selection */
      }
    }
    clearIfPrinted()
    window.addEventListener('focus', clearIfPrinted)
    return () => window.removeEventListener('focus', clearIfPrinted)
  }, [])

  const toggleRow = (id: string) =>
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  const togglePage = () =>
    setSelected((cur) =>
      allOnPageSelected ? cur.filter((id) => !pageIds.includes(id)) : [...cur, ...pageIds.filter((id) => !cur.includes(id))],
    )
  // Print order follows the tick order, which is also the row order the user sees.
  const labelsHref = `/assets/labels?ids=${selected.join(',')}`

  /* ---------- Phase 15: bulk edit of the ticked assets ---------- */
  // A SNAPSHOT of the ids, not the live selection: saving clears the selection, and the dialog then
  // shows its own result instead of "Edit 0 assets".
  const [bulkIds, setBulkIds] = useState<string[] | null>(null)
  const onBulkSaved = (res: BulkEditResult) => {
    setSelected([])
    setBanner({
      kind: res.skipped.length ? 'warn' : 'info',
      text: res.skipped.length
        ? t('bulk:savedBannerSkipped', { count: res.updated, skipped: res.skipped.length })
        : t('bulk:savedBanner', { count: res.updated }),
    })
  }

  return (
    <>
      <PageHeader
        title={t('list.title')}
        subtitle={t('list.subtitle')}
        actions={
          <>
            {/* Always visible: bulk printing is its own task, not something you find after printing one sticker. */}
            <Link to="/assets/labels"><Button variant="secondary"><Printer className="h-4 w-4" /> {t('common:printLabels')}</Button></Link>
            {/* Phase 25 FE-25A — the same list as a file, with the filters it is showing. Visible (and
                disabled, with a reason) for a role that may not export: discoverable, but honest. */}
            <ExportMenu
              disabled={!canExport}
              pending={exportAssets.isPending}
              note={exportNote}
              onPick={runExport}
            />
            {can(user?.role, 'assets.new') && (
              <Link to="/assets/new"><Button><Plus className="h-4 w-4" /> {t('list.newAsset')}</Button></Link>
            )}
          </>
        }
      />
      {banner && (
        <div className={`mb-4 flex items-center gap-2 rounded-lg border px-4 py-3 text-xs ${banner.kind === 'warn' ? 'border-red-200 bg-red-50 text-red-900 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200' : 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200'}`}>
          {banner.text}
          <button className="ms-auto text-slate-400 hover:text-slate-600" onClick={() => setBanner(null)} aria-label={t('common:dismiss')}>✕</button>
        </div>
      )}

      {selected.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-brand-200 bg-brand-50 px-4 py-2.5 print:hidden dark:border-brand-500/30 dark:bg-brand-500/10">
          <span className="text-sm font-semibold text-brand-900 dark:text-brand-200">
            {t('list.selected', { count: selected.length })}
          </span>
          <Link to={labelsHref}><Button size="sm"><Printer className="h-4 w-4" /> {t('list.printSelected', { count: selected.length })}</Button></Link>
          {/* Phase 15 — the same selection, edited in one go. */}
          {isAdmin && (
            <Button size="sm" variant="secondary" onClick={() => setBulkIds([...selected])}>
              <Pencil className="h-4 w-4" /> {t('bulk:edit.open', { count: selected.length })}
            </Button>
          )}
          <button type="button" onClick={() => setSelected([])} className="text-xs font-medium text-brand-800 underline-offset-2 hover:underline dark:text-brand-300">
            {t('common:clear')}
          </button>
          <span className="ms-auto text-xs text-slate-500">{t('list.sheetNote')}</span>
        </div>
      )}

      {bulkIds && (
        <BulkEditDialog ids={bulkIds} onClose={() => setBulkIds(null)} onSaved={onBulkSaved} />
      )}

      <div className="card mb-4 p-4">
        <div className="grid items-start gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <div className="relative sm:col-span-2 lg:col-span-1">
            <Search className="pointer-events-none absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
            <Input value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder={t('list.searchPlaceholder')} className="ps-9" aria-label={t('list.searchAria')} />
          </div>
          <SearchableSelect
            options={(categories.data ?? []).map((c) => ({ value: c.id, label: `${c.parentId ? '— ' : ''}${c.name}` }))}
            value={categoryId}
            onChange={(v) => setFilter({ categoryId: v })}
            placeholder={t('list.categoriesPlaceholder')}
            selectPlaceholder={t('list.anyCategory')}
            notFound={t('common:notFound')}
          />
          <Select value={condition} onChange={(e) => setFilter({ condition: e.target.value, conditionIn: '' })} aria-label={t('common:condition')}>
            <option value="">{t('list.anyCondition')}</option>
            {CONDITIONS.map((c) => <option key={c} value={c}>{enumLabel(t, 'condition', c)}</option>)}
          </Select>
          <Select value={status} onChange={(e) => setFilter({ status: e.target.value })} aria-label={t('common:status')}>
            <option value="">{t('list.anyStatus')}</option>
            {ASSET_STATUSES.map((c) => <option key={c} value={c}>{enumLabel(t, 'status', c)}</option>)}
          </Select>
          {/* Rooms arrive asynchronously: while loading the control is disabled and says so instead of
              offering an empty dropdown; an empty or failed rooms list explains itself in the menu. */}
          <Select
            value={roomId}
            onChange={(e) => setFilter({ roomId: e.target.value })}
            aria-label={t('common:room')}
            disabled={rooms.isLoading}
          >
            <option value="">{rooms.isLoading ? t('common:loading') : t('list.anyRoom')}</option>
            {rooms.isError && <option value="" disabled>{t('list.roomsLoadFailed')}</option>}
            {rooms.isSuccess && (rooms.data ?? []).length === 0 && (
              <option value="" disabled>{t('list.noRooms')}</option>
            )}
            {(rooms.data ?? []).map((r) => <option key={r.id} value={r.id} dir="ltr">{r.code}</option>)}
          </Select>
          <SearchableSelect
            options={(employees.data?.items ?? []).map((e) => ({ value: e.id, label: e.fullName }))}
            value={holderId}
            onChange={(v) => setFilter({ holderId: v })}
            placeholder={t('list.holdersPlaceholder')}
            selectPlaceholder={t('list.anyHolder')}
            notFound={t('common:notFound')}
          />
          {/* Phase 20 FE-20B — the dashboard's poor/damaged and missing-photo cards have no select of their own, so
              each gets a tick here; picking a single condition in the select above drops the comma list (one
              question, one answer) and its chip follows either way. */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 sm:col-span-2 lg:col-span-5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{t('list.quickHeading')}</span>
            <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-slate-300 accent-brand-600 dark:border-slate-600"
                checked={conditionList.length > 0}
                onChange={(e) => setFilter({ conditionIn: e.target.checked ? 'POOR,DAMAGED' : '', condition: '' })}
              />
              {t('list.poorDamaged')}
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-slate-300 accent-brand-600 dark:border-slate-600"
                checked={missingPhoto}
                onChange={(e) => setFilter({ missingPhoto: e.target.checked ? '1' : '' })}
                aria-label={t('list.noPhotos')}
              />
              {t('list.noPhotos')}
            </label>
            {f.dirty && (
              <Button variant="ghost" size="sm" onClick={clearFilters} className="ms-auto text-slate-600">
                <X className="h-4 w-4" /> {t('list.clearFilters')}
              </Button>
            )}
          </div>
        </div>

        {chips.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3 dark:border-slate-700" data-testid="filter-chips">
            {chips.map((chip) => (
              <span
                key={chip.key}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-slate-200 bg-slate-50 py-0.5 pe-0.5 ps-2.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <span className="font-medium text-slate-500 dark:text-slate-400">{chip.label}</span>
                {chip.value && (
                  <>
                    <span aria-hidden="true" className="text-slate-300 dark:text-slate-600">:</span>
                    <bdi className="inline-block max-w-[12rem] truncate align-middle font-medium text-slate-800 dark:text-slate-100">{chip.value}</bdi>
                  </>
                )}
                <button
                  type="button"
                  onClick={chip.remove}
                  aria-label={t('list.chips.remove', { label: chip.label })}
                  title={t('list.chips.remove', { label: chip.label })}
                  className="ms-0.5 rounded-full p-0.5 text-slate-400 transition hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-slate-600"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="card overflow-hidden">
        {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? <div className="p-4"><AssetError error={list.error} onRetry={() => list.refetch()} /></div> : !data?.items.length ? (
          <EmptyState title={t('list.emptyTitle')} hint={t('list.emptyHint')} />
        ) : (
          <>
            <TableWrap>
              <thead className="bg-slate-50">
                <tr>
                  <th className="th w-10">
                    <input
                      ref={headBox}
                      type="checkbox"
                      className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                      checked={allOnPageSelected}
                      onChange={togglePage}
                      aria-label={allOnPageSelected ? t('list.clearPageSelectionAria') : t('list.selectAllAria')}
                      title={t('list.selectAllTitle')}
                    />
                  </th>
                  <SortTh label={t('common:code')} sortKey="code" sort={sort} order={order} onSort={toggle} />
                  <SortTh label={t('common:name')} sortKey="name" sort={sort} order={order} onSort={toggle} />
                  <SortTh label={t('common:category')} sortKey="category" sort={sort} order={order} onSort={toggle} />
                  <th className="th">{t('list.colImeiSerial')}</th>
                  <SortTh label={t('common:condition')} sortKey="condition" sort={sort} order={order} onSort={toggle} />
                  <SortTh label={t('common:status')} sortKey="status" sort={sort} order={order} onSort={toggle} />
                  <th className="th">{t('list.colHolder')}</th>
                  <SortTh label={t('list.colCreated')} sortKey="createdAt" sort={sort} order={order} onSort={toggle} /><th className="th">{t('list.colView')}</th>{isAdmin && <th className="th">{t('common:actions')}</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.items.map((a) => (
                  <tr key={a.id} className={`hover:bg-slate-50 ${selected.includes(a.id) ? 'bg-brand-50/60 dark:bg-brand-500/15' : ''}`}>
                    <td className="td">
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                        checked={selected.includes(a.id)}
                        onChange={() => toggleRow(a.id)}
                        aria-label={t('list.selectRowAria', { code: a.code })}
                      />
                    </td>
                    <td className="td font-mono text-xs font-semibold"><Link to={`/assets/${a.id}`} className="text-brand-700 hover:underline" dir="ltr">{a.code}</Link></td>
                    <td className="td">{a.name}{a.qty > 1 && <span className="ms-1 text-xs text-slate-400" dir="ltr">{t('list.quantity', { count: a.qty })}</span>}</td>
                    <td className="td">{a.category?.name ?? '—'}</td>
                    <td className="td font-mono text-xs" dir="ltr">{a.imei ?? a.serialNumber ?? '—'}</td>
                    <td className="td"><ConditionLabel value={a.condition} /></td>
                    <td className="td"><StatusLabel value={a.status} /></td>
                    <td className="td">{a.currentHolder?.fullName ?? '—'}</td>
                    <td className="td whitespace-nowrap text-xs">{a.createdAt ? fmtDate(a.createdAt) : '—'}</td>
                    <td className="td"><Link to={`/assets/${a.id}`}><Button size="sm" variant="secondary">{t('list.colView')}</Button></Link></td>
                    {isAdmin && (
                      <td className="td">
                        <div className="flex gap-1">
                          <Link to={`/assets/${a.id}/edit`}><Button size="sm" variant="ghost" aria-label={t('list.editAria', { code: a.code })}><Pencil className="h-4 w-4" /></Button></Link>
                          <ArchiveAssetButton asset={a} onMessage={setBanner} />
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </TableWrap>
            <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={(p) => f.set({ page: p > 1 ? p : null })} />
          </>
        )}
      </div>
    </>
  )
}
