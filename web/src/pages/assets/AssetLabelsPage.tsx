import { useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { useSmartBack } from '@/lib/back'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, CheckSquare, ChevronLeft, ChevronRight, Printer, Square, TriangleAlert, X } from 'lucide-react'
import { useAssets, useAssetsByIds, useCategories, useLabelSettings, useRooms } from '@/api/hooks'
import { useDebouncedValue, useListUrlState, useScrollRestore } from '@/hooks/listUrlState'
import type { Asset } from '@/api/types'
import QrLabel, { LabelPrintModeSwitch, QrLabelSheet, assetLabelLines, labelColumnsPerSheet, labelRowsPerSheet, stickersPerSheet, useLabelPrintMode } from '@/components/QrLabel'
import { assetToken } from '@/lib/qr'
import { Button, Field, Input, Select, Spinner } from '@/components/ui'
import { AssetError, StatusLabel, enumLabel } from './assetUi'

/**
 * `/assets/labels?ids=<csv>` — the sticker sheet (Phase 11 FE-Q1, settings-driven since Phase 12,
 * built-in picker since Phase 12.1).
 *
 * Mounted OUTSIDE the app layout (like the receipts) so the sidebar and header never print.
 * Two states on one page:
 *   - **pick**  — search / filter the inventory and tick the assets to print (also the landing
 *                 state when the URL carries no ids, so the page is useful on its own);
 *   - **sheet** — one sticker per ticked asset, in the order they were picked, laid out with the
 *                 saved design (paper size, columns, gap, margin, QR size, fields), plus a
 *                 "copies" count for re-labelling a shelf.
 * Picking happens from the already-loaded list page, so ticking 40 assets costs one request, not 40.
 * A deleted / forbidden id is skipped with a quiet notice instead of breaking the whole sheet.
 *
 * Phase 13: only the chrome is translated. The sheet itself is print geometry, so both the sheet and
 * every sticker inside it are pinned to LTR (`dir="ltr"` in QrLabelSheet / QrLabel) — an Arabic page
 * still prints the sticker the way it has always printed.
 *
 * Phase 17 FE-17B: the toolbar carries the print-mode switch (A4 sheet / single label). The mode is
 * remembered per browser (`hvs:label-print-mode`, see QrLabel.tsx); `single` prints one sticker per
 * page at the saved size and skips the sheet/grid entirely, `a4` is the sheet described above.
 */

/** Split the `ids` param, drop blanks and duplicates, keep the original order. */
function parseIds(raw: string | null): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(',')) {
    const id = part.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

const PAGE_SIZE = 50
const PICKER_STATUSES = ['AVAILABLE', 'ASSIGNED', 'RETURNED', 'DISPOSED'] as const

export default function AssetLabelsPage() {
  const { t } = useTranslation(['assets', 'common'])
  const location = useLocation()
  const [sp, setSp] = useSearchParams()
  const ids = useMemo(() => parseIds(sp.get('ids')), [sp])

  const settings = useLabelSettings()
  const goBack = useSmartBack('/assets')
  // Arriving with ids (from the assets list) → the sheet; otherwise start in the picker.
  const [mode, setMode] = useState<'pick' | 'sheet'>(() => (ids.length ? 'sheet' : 'pick'))
  const [picked, setPicked] = useState<Map<string, Asset>>(new Map())
  const [copies, setCopies] = useState(1)

  /* ---------- Phase 18: the picker's filters live in the URL ---------- */
  // Same rule as the assets list: the URL is the only source of truth, so leaving this page and
  // coming back (Back, or a shared link) keeps the same filters, order and page.
  const f = useListUrlState(['q', 'categoryId', 'roomId', 'status', 'page'])
  useScrollRestore(location.pathname)

  const search = f.get('q')
  // The box keeps its own state (no lost caret); typing reaches the URL through a debounce.
  const [q, setQ] = useState(search)
  const dq = useDebouncedValue(q, 350)
  useEffect(() => setQ(search), [search])
  useEffect(() => {
    if (dq !== search) f.set({ q: dq, page: null })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dq])

  const categoryId = f.get('categoryId')
  const roomId = f.get('roomId')
  // `status` absent = the picker's usual "Available"; `ALL` = any status (the API then gets no status).
  const statusParam = f.get('status')
  const status = statusParam || 'AVAILABLE'
  const apiStatus = statusParam === 'ALL' ? undefined : status
  const page = Math.max(1, Number(f.get('page')) || 1)

  /** Any filter change goes back to page 1 in the SAME set() call; empty values leave the URL. */
  const setFilter = (patch: Record<string, string>) => f.set({ ...patch, page: null })

  const categories = useCategories()
  const rooms = useRooms()
  const list = useAssets({ q: search || undefined, categoryId: categoryId || undefined, roomId: roomId || undefined, status: apiStatus, page, pageSize: PAGE_SIZE })

  // The ids path stays as it was: one fetch per id, only for the ids the URL names.
  const idQueries = useAssetsByIds(ids)
  const fromIds: Asset[] = idQueries.map((x) => x.data).filter((a): a is Asset => !!a)
  const loadingIds = idQueries.some((x) => x.isLoading)

  // Seed the selection from the ids the assets list sent, so "Change selection" starts pre-ticked.
  // Waits until every id has settled first: seeding on the first arrival froze the sheet at one
  // sticker whenever the other requests were still in flight (`prev.size > 0` then kept it there).
  const idsSettled = idQueries.length > 0 && idQueries.every((x) => !x.isLoading)
  useEffect(() => {
    if (!idsSettled || fromIds.length === 0) return
    setPicked((prev) => {
      if (prev.size > 0) return prev
      return new Map(fromIds.map((a) => [a.id, a]))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsSettled, fromIds.map((a) => a.id).join(',')])

  const chosen = useMemo(() => [...picked.values()], [picked])
  const sheetAssets = useMemo(() => {
    const base = chosen.length ? chosen : fromIds
    const times = Math.min(Math.max(1, Math.trunc(copies) || 1), 20)
    if (times === 1) return base
    return base.flatMap((a) => Array.from({ length: times }, () => a))
  }, [chosen, fromIds, copies])

  const perSheet = stickersPerSheet(settings)
  const columns = labelColumnsPerSheet(settings)
  const rows = labelRowsPerSheet(settings)
  const sheets = Math.max(1, Math.ceil(sheetAssets.length / perSheet))
  // Phase 17 FE-17B: `a4` keeps the sheet above; `single` is one sticker per page on a label printer.
  // The mode is remembered in this browser (localStorage `hvs:label-print-mode`), not in the shared
  // design, so it survives visits without changing what the other machines print.
  const [printMode] = useLabelPrintMode()
  const singleMode = printMode === 'single'
  // Warn whenever an id from `?ids=` did not load — even if the others did. The old gate only
  // spoke when nothing loaded at all, so a deleted / out-of-scope id silently printed fewer stickers.
  const missing = !loadingIds && fromIds.length < ids.length

  const toggle = (asset: Asset) => {
    setPicked((prev) => {
      const next = new Map(prev)
      if (next.has(asset.id)) next.delete(asset.id)
      else next.set(asset.id, asset)
      return next
    })
  }

  const togglePage = (add: boolean) => {
    const items = list.data?.items ?? []
    setPicked((prev) => {
      const next = new Map(prev)
      for (const a of items) (add ? next.set(a.id, a) : next.delete(a.id))
      return next
    })
  }

  const goToSheet = () => {
    // Keep the URL shareable / refresh-safe: the sheet state names exactly what is on it, and the
    // picker's filters ride along so "Change selection" comes back to the same list.
    const next = new URLSearchParams(sp)
    if (chosen.length) next.set('ids', chosen.map((a) => a.id).join(','))
    else next.delete('ids')
    if (copies > 1) next.set('copies', String(copies))
    else next.delete('copies')
    setSp(next, { replace: true })
    setMode('sheet')
  }

  /** Sheet → picker. Also drops `ids` from the URL so a refresh stays in the picker instead of
   *  bouncing back to the sheet the user just left. */
  const changeSelection = () => {
    const next = new URLSearchParams(sp)
    next.delete('ids')
    setSp(next, { replace: true })
    setMode('pick')
  }

  const totalPages = Math.max(1, Math.ceil((list.data?.total ?? 0) / PAGE_SIZE))
  const pageAllSelected = (list.data?.items ?? []).length > 0 && (list.data?.items ?? []).every((a) => picked.has(a.id))

  // Once the print dialog closes, flag it so the assets list drops its selection ("clear after
  // printing"), including when the browser restores the list from bfcache.
  useEffect(() => {
    const onAfterPrint = () => {
      try {
        sessionStorage.setItem('hvs:labels-printed', String(Date.now()))
      } catch {
        /* storage disabled — navigating back unmounts the list anyway */
      }
    }
    window.addEventListener('afterprint', onAfterPrint)
    return () => window.removeEventListener('afterprint', onAfterPrint)
  }, [])

  // ---- picker -------------------------------------------------------------------------------
  if (mode === 'pick') {
    const items = list.data?.items ?? []
    return (
      <div className="min-h-screen bg-slate-100 px-4 py-8">
        <div className="mx-auto max-w-5xl">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              {/* Back to wherever they came from — the filtered list, or the asset page — not a bare /assets.
                  The label is the neutral "Back" because the destination depends on the history. */}
              <button
                type="button"
                onClick={goBack}
                className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
              >
                <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('common:back')}
              </button>
              <h1 className="mt-2 text-xl font-semibold text-slate-900">{t('labels.title')}</h1>
              <p className="text-sm text-slate-500">{t('labels.subtitle')}</p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-slate-600">{t('labels.selected', { count: picked.size })}</span>
              <Link to="/assets/labels/template" className="text-xs font-medium text-brand-700 hover:underline">
                {t('labels.templateLink')}
              </Link>
              <Button onClick={goToSheet} disabled={picked.size === 0}>
                <Printer className="h-4 w-4" /> {t('labels.previewPrint')}
              </Button>
            </div>
          </div>

          <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label={t('common:search')}>
              <Input
                value={q}
                placeholder={t('labels.searchPlaceholder')}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setQ(q.trim())
                    setFilter({ q: q.trim() })
                  }
                }}
              />
            </Field>
            <Field label={t('common:category')}>
              <Select value={categoryId} onChange={(e) => setFilter({ categoryId: e.target.value })} aria-label={t('common:category')}>
                <option value="">{t('labels.anyCategory')}</option>
                {(categories.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label={t('common:room')}>
              <Select value={roomId} onChange={(e) => setFilter({ roomId: e.target.value })} aria-label={t('common:room')}>
                <option value="">{t('labels.anyRoom')}</option>
                {(rooms.data ?? []).map((r) => <option key={r.id} value={r.id} dir="ltr">{r.code}</option>)}
              </Select>
            </Field>
            <Field label={t('common:status')}>
              {/* '' = any status (kept as `status=ALL` in the URL, never sent to the API). */}
              <Select value={statusParam === 'ALL' ? '' : status} onChange={(e) => setFilter({ status: e.target.value || 'ALL' })} aria-label={t('common:status')}>
                <option value="">{t('labels.anyStatus')}</option>
                {PICKER_STATUSES.map((s) => <option key={s} value={s}>{enumLabel(t, 'status', s)}</option>)}
              </Select>
            </Field>
            <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-4">
              <Button variant="secondary" size="sm" onClick={() => { setQ(q.trim()); setFilter({ q: q.trim() }) }}>{t('labels.applySearch')}</Button>
              <Button variant="secondary" size="sm" onClick={() => { setQ(''); f.clear() }}>{t('labels.reset')}</Button>
              <span className="ms-auto text-xs text-slate-500">{t('labels.match', { count: list.data?.total ?? 0 })}</span>
            </div>
          </div>

          <div className="card overflow-hidden">
            {list.isLoading ? <Spinner label={t('common:loading')} /> : list.isError ? <AssetError error={list.error} onRetry={() => void list.refetch()} /> : (
              <>
                <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-2">
                  <Button variant="secondary" size="sm" onClick={() => togglePage(!pageAllSelected)}>
                    {pageAllSelected ? <Square className="h-4 w-4" /> : <CheckSquare className="h-4 w-4" />}
                    {pageAllSelected ? t('labels.clearPage') : t('labels.selectPage')}
                  </Button>
                  {picked.size > 0 && (
                    <Button variant="ghost" size="sm" onClick={() => setPicked(new Map())}>
                      <X className="h-4 w-4" /> {t('labels.clearSelection')}
                    </Button>
                  )}
                </div>
                <ul className="divide-y divide-slate-100">
                  {items.map((a) => {
                    const on = picked.has(a.id)
                    return (
                      <li key={a.id}>
                        <label className="flex cursor-pointer items-center gap-3 px-4 py-2.5 hover:bg-slate-50">
                          <input type="checkbox" checked={on} onChange={() => toggle(a)} className="h-4 w-4 rounded border-slate-300" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-slate-900">{a.name}</span>
                            <span className="block font-mono text-xs text-slate-500" dir="ltr">
                              {a.code}
                              {a.serialNumber ? ` · ${a.serialNumber}` : ''}
                              {a.imei ? ` · IMEI ${a.imei}` : ''}
                            </span>
                          </span>
                          <span className="hidden shrink-0 text-xs text-slate-500 sm:block">{a.category?.name}</span>
                          <span className="shrink-0 text-xs text-slate-500" dir="ltr">{a.room?.code ?? '—'}</span>
                          <StatusLabel value={a.status} />
                        </label>
                      </li>
                    )
                  })}
                  {items.length === 0 && <li className="p-6 text-sm text-slate-500">{t('labels.noMatch')}</li>}
                </ul>
                {totalPages > 1 && (
                  <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2 text-sm">
                    <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => f.set({ page: page - 1 > 1 ? page - 1 : null })}><ChevronLeft className="h-4 w-4 rtl:rotate-180" /> {t('common:previous')}</Button>
                    <span className="text-slate-500">{t('common:pageOf', { page, pages: totalPages })}</span>
                    <Button variant="secondary" size="sm" disabled={page >= totalPages} onClick={() => f.set({ page: page + 1 })}>{t('common:next')} <ChevronRight className="h-4 w-4 rtl:rotate-180" /></Button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    )
  }

  // ---- sheet --------------------------------------------------------------------------------
  return (
    <div className="labels-root min-h-screen bg-slate-100 px-4 py-8 print:m-0 print:bg-white print:p-0">
      <div className="mx-auto mb-6 flex max-w-[210mm] flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm print:hidden">
        <div className="flex flex-wrap items-center gap-3">
          {/* Same smart back as the picker: a deep-linked sheet can leave the page in one click
              instead of being stranded on the browser Back button (which exits the app). */}
          <Button variant="ghost" size="sm" onClick={goBack}>
            <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('common:back')}
          </Button>
          <Button variant="ghost" size="sm" onClick={changeSelection}>
            <CheckSquare className="h-4 w-4" /> {t('labels.changeSelection')}
          </Button>
          <span className="text-sm text-slate-500">
            {sheetAssets.length === 0
              ? t('labels.noAssetSelected')
              : [
                t('labels.stickers', { count: sheetAssets.length }),
                ...(singleMode
                  ? [t('labels.singleRun', { width: settings.paper.widthMm, height: settings.paper.heightMm })]
                  : [
                    t('labels.sheets', { count: sheets }),
                    t('labels.sheetDetail', { columns, rows, width: settings.paper.widthMm, height: settings.paper.heightMm }),
                  ]),
              ].join(' · ')}
          </span>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            {t('labels.copies')}
            <Input
              type="number"
              min={1}
              max={20}
              value={copies}
              onChange={(e) => setCopies(Math.min(20, Math.max(1, Number(e.target.value) || 1)))}
              className="w-16"
              aria-label={t('labels.copiesAria')}
            />
          </label>
          <LabelPrintModeSwitch />
        </div>
        <Button onClick={() => window.print()} disabled={loadingIds || sheetAssets.length === 0}>
          <Printer className="h-4 w-4" /> {t('common:print')}
        </Button>
      </div>

      {loadingIds && (
        <div className="mx-auto max-w-[210mm] rounded-xl border border-slate-200 bg-white p-10 print:hidden">
          <Spinner label={t('labels.loadingAssets')} />
        </div>
      )}

      {missing && !loadingIds && (
        <div className="mx-auto mb-4 flex max-w-[210mm] items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 print:hidden dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('labels.missing', { missing: ids.length - fromIds.length, count: ids.length })}</span>
        </div>
      )}

      {!loadingIds && sheetAssets.length === 0 && (
        <div className="mx-auto max-w-[210mm] rounded-xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-600 print:hidden">
          {t('labels.nothingToPrint')}{' '}
          <button type="button" className="text-brand-700 hover:underline" onClick={changeSelection}>{t('labels.pickAssets')}</button>{' '}
          {t('labels.toMakeSheet')}
        </div>
      )}

      {sheetAssets.length > 0 && (singleMode ? (
        // Single-label mode: one sticker per page at the design's own size, no sheet and no grid.
        // `QrLabelSheet` emits `@page { size: <w>mm <h>mm; margin: 0 }` from the same settings.
        <QrLabelSheet key="single" settings={settings}>
          {sheetAssets.map((a, i) => (
            <QrLabel
              key={`${a.id}-single-${i}`}
              variant="asset"
              token={assetToken(a.id)}
              code={a.code}
              name={a.name}
              serial={a.imei ?? a.serialNumber ?? null}
              settings={settings}
              lines={assetLabelLines(a, settings)}
            />
          ))}
        </QrLabelSheet>
      ) : (() => {
        // Chunk into real pages: a sticker never straddles a page boundary, so nothing is clipped.
        const pages: Asset[][] = []
        for (let i = 0; i < sheetAssets.length; i += perSheet) pages.push(sheetAssets.slice(i, i + perSheet))
        return pages.map((pageAssets, pageIndex) => (
          <QrLabelSheet
            key={pageIndex}
            className="labels-sheet"
            settings={settings}
            breakAfter={pageIndex < pages.length - 1}
          >
            {pageAssets.map((a, i) => (
              <QrLabel
                key={`${a.id}-${pageIndex}-${i}`}
                variant="asset"
                token={assetToken(a.id)}
                code={a.code}
                name={a.name}
                serial={a.imei ?? a.serialNumber ?? null}
                settings={settings}
                lines={assetLabelLines(a, settings)}
              />
            ))}
          </QrLabelSheet>
        ))
      })())}

      <style>{`
        @media print {
          .labels-root { padding: 0 !important; }
        }
      `}</style>
    </div>
  )
}
