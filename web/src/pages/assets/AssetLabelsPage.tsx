import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowLeft, CheckSquare, ChevronLeft, ChevronRight, Printer, Square, TriangleAlert, X } from 'lucide-react'
import { useAssets, useAssetsByIds, useCategories, useLabelSettings, useRooms } from '@/api/hooks'
import type { Asset } from '@/api/types'
import QrLabel, { QrLabelSheet, assetLabelLines, labelColumnsPerSheet, labelRowsPerSheet, stickersPerSheet } from '@/components/QrLabel'
import { assetToken } from '@/lib/qr'
import { Badge, Button, ErrorState, Field, Input, Select, Spinner } from '@/components/ui'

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

export default function AssetLabelsPage() {
  const [sp, setSp] = useSearchParams()
  const ids = useMemo(() => parseIds(sp.get('ids')), [sp])

  const settings = useLabelSettings()
  // Arriving with ids (from the assets list) → the sheet; otherwise start in the picker.
  const [mode, setMode] = useState<'pick' | 'sheet'>(() => (ids.length ? 'sheet' : 'pick'))
  const [picked, setPicked] = useState<Map<string, Asset>>(new Map())
  const [copies, setCopies] = useState(1)

  // Filters for the picker
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [roomId, setRoomId] = useState('')
  const [status, setStatus] = useState('AVAILABLE')
  const [page, setPage] = useState(1)

  const categories = useCategories()
  const rooms = useRooms()
  const list = useAssets({ q: search || undefined, categoryId: categoryId || undefined, roomId: roomId || undefined, status: status || undefined, page, pageSize: PAGE_SIZE })

  // The ids path stays as it was: one fetch per id, only for the ids the URL names.
  const idQueries = useAssetsByIds(ids)
  const fromIds: Asset[] = idQueries.map((x) => x.data).filter((a): a is Asset => !!a)
  const loadingIds = idQueries.some((x) => x.isLoading)

  // Seed the selection from the ids the assets list sent, so "Change selection" starts pre-ticked.
  useEffect(() => {
    if (fromIds.length === 0) return
    setPicked((prev) => {
      if (prev.size > 0) return prev
      return new Map(fromIds.map((a) => [a.id, a]))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromIds.map((a) => a.id).join(',')])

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
  const missing = !chosen.length && fromIds.length < ids.length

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
    // Keep the URL shareable / refresh-safe: the sheet state names exactly what is on it.
    setSp(chosen.length ? { ids: chosen.map((a) => a.id).join(','), ...(copies > 1 ? { copies: String(copies) } : {}) } : {}, { replace: true })
    setMode('sheet')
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
              <Link to="/assets" className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900">
                <ArrowLeft className="h-4 w-4" /> Back to assets
              </Link>
              <h1 className="mt-2 text-xl font-semibold text-slate-900">Print asset labels</h1>
              <p className="text-sm text-slate-500">Tick the assets you want stickers for — one page, as many as fit on the sheet.</p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-slate-600">{picked.size} selected</span>
              <Button onClick={goToSheet} disabled={picked.size === 0}>
                <Printer className="h-4 w-4" /> Preview &amp; print
              </Button>
            </div>
          </div>

          <div className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Search">
              <Input
                value={q}
                placeholder="Code, name, IMEI, serial…"
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setSearch(q.trim())
                    setPage(1)
                  }
                }}
              />
            </Field>
            <Field label="Category">
              <Select value={categoryId} onChange={(e) => { setCategoryId(e.target.value); setPage(1) }} aria-label="Category">
                <option value="">Any category</option>
                {(categories.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label="Room">
              <Select value={roomId} onChange={(e) => { setRoomId(e.target.value); setPage(1) }} aria-label="Room">
                <option value="">Any room</option>
                {(rooms.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}
              </Select>
            </Field>
            <Field label="Status">
              <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1) }} aria-label="Status">
                <option value="">Any status</option>
                {['AVAILABLE', 'ASSIGNED', 'RETURNED', 'DISPOSED'].map((s) => <option key={s} value={s}>{s[0] + s.slice(1).toLowerCase()}</option>)}
              </Select>
            </Field>
            <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-4">
              <Button variant="secondary" size="sm" onClick={() => setSearch(q.trim())}>Apply search</Button>
              <Button variant="secondary" size="sm" onClick={() => { setQ(''); setSearch(''); setCategoryId(''); setRoomId(''); setStatus('AVAILABLE'); setPage(1) }}>Reset</Button>
              <span className="ml-auto text-xs text-slate-500">{list.data?.total ?? 0} asset{list.data?.total === 1 ? '' : 's'} match</span>
            </div>
          </div>

          <div className="card overflow-hidden">
            {list.isLoading ? <Spinner /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} /> : (
              <>
                <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-2">
                  <Button variant="secondary" size="sm" onClick={() => togglePage(!pageAllSelected)}>
                    {pageAllSelected ? <Square className="h-4 w-4" /> : <CheckSquare className="h-4 w-4" />}
                    {pageAllSelected ? 'Clear this page' : 'Select this page'}
                  </Button>
                  {picked.size > 0 && (
                    <Button variant="ghost" size="sm" onClick={() => setPicked(new Map())}>
                      <X className="h-4 w-4" /> Clear selection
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
                            <span className="block font-mono text-xs text-slate-500">
                              {a.code}
                              {a.serialNumber ? ` · ${a.serialNumber}` : ''}
                              {a.imei ? ` · IMEI ${a.imei}` : ''}
                            </span>
                          </span>
                          <span className="hidden shrink-0 text-xs text-slate-500 sm:block">{a.category?.name}</span>
                          <span className="shrink-0 text-xs text-slate-500">{a.room?.code ?? '—'}</span>
                          <Badge tone={a.status === 'AVAILABLE' ? 'green' : a.status === 'ASSIGNED' ? 'blue' : 'slate'}>{a.status[0] + a.status.slice(1).toLowerCase()}</Badge>
                        </label>
                      </li>
                    )
                  })}
                  {items.length === 0 && <li className="p-6 text-sm text-slate-500">No assets match these filters.</li>}
                </ul>
                {totalPages > 1 && (
                  <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2 text-sm">
                    <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}><ChevronLeft className="h-4 w-4" /> Previous</Button>
                    <span className="text-slate-500">Page {page} of {totalPages}</span>
                    <Button variant="secondary" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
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
          <Button variant="ghost" size="sm" onClick={() => setMode('pick')}>
            <ArrowLeft className="h-4 w-4" /> Change selection
          </Button>
          <span className="text-sm text-slate-500">
            {sheetAssets.length === 0
              ? 'No asset selected'
              : `${sheetAssets.length} sticker${sheetAssets.length === 1 ? '' : 's'} · ${sheets} A4 sheet${sheets === 1 ? '' : 's'} (${columns} × ${rows} per sheet · ${settings.paper.widthMm} × ${settings.paper.heightMm} mm)`}
          </span>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            Copies
            <Input
              type="number"
              min={1}
              max={20}
              value={copies}
              onChange={(e) => setCopies(Math.min(20, Math.max(1, Number(e.target.value) || 1)))}
              className="w-16"
              aria-label="Copies of each sticker"
            />
          </label>
        </div>
        <Button onClick={() => window.print()} disabled={loadingIds || sheetAssets.length === 0}>
          <Printer className="h-4 w-4" /> Print
        </Button>
      </div>

      {loadingIds && (
        <div className="mx-auto max-w-[210mm] rounded-xl border border-slate-200 bg-white p-10 print:hidden">
          <Spinner label="Loading assets…" />
        </div>
      )}

      {missing && !loadingIds && (
        <div className="mx-auto mb-4 flex max-w-[210mm] items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 print:hidden">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {ids.length - fromIds.length} of the {ids.length} selected id{ids.length === 1 ? '' : 's'}{' '}
            could not be loaded (deleted, or not in your rooms) — those stickers were skipped.
          </span>
        </div>
      )}

      {!loadingIds && sheetAssets.length === 0 && (
        <div className="mx-auto max-w-[210mm] rounded-xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-600 print:hidden">
          Nothing to print. <button type="button" className="text-brand-700 hover:underline" onClick={() => setMode('pick')}>Pick assets</button> to make a sheet.
        </div>
      )}

      {sheetAssets.length > 0 && (() => {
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
      })()}

      <style>{`
        @media print {
          .labels-root { padding: 0 !important; }
        }
      `}</style>
    </div>
  )
}
