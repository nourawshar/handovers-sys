import { useEffect, useMemo } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Printer, TriangleAlert } from 'lucide-react'
import { useAssetsByIds, useLabelSettings } from '@/api/hooks'
import type { Asset } from '@/api/types'
import QrLabel, { QrLabelSheet, assetLabelLines, labelColumnsPerSheet, labelRowsPerSheet, stickersPerSheet } from '@/components/QrLabel'
import { assetToken } from '@/lib/qr'
import { Button, ErrorState, Spinner } from '@/components/ui'

/**
 * `/assets/labels?ids=<csv>` — the bulk sticker sheet (Phase 11 FE-Q1, settings-driven since Phase 12).
 *
 * Mounted OUTSIDE the app layout (like the receipts) so the sidebar and header never print.
 * One sticker per ticked asset, in the order the list sent them, laid out with the saved design
 * (`GET /settings/label`): paper size, columns, gap, margin, QR size and which fields are printed.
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

export default function AssetLabelsPage() {
  const [sp] = useSearchParams()
  const ids = useMemo(() => parseIds(sp.get('ids')), [sp])
  const queries = useAssetsByIds(ids)
  const settings = useLabelSettings()

  const loading = queries.some((q) => q.isLoading)
  const preferredError = queries.find((q) => q.isError)?.error
  const assets: Asset[] = queries.map((q) => q.data).filter((a): a is Asset => !!a)
  const missing = assets.length < ids.length
  const perSheet = stickersPerSheet(settings)
  const sheets = Math.max(1, Math.ceil(assets.length / perSheet))
  const columns = labelColumnsPerSheet(settings)
  const rows = labelRowsPerSheet(settings)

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

  return (
    <div className="labels-root min-h-screen bg-slate-100 px-4 py-8 print:m-0 print:bg-white print:p-0">
      <div className="mx-auto mb-6 flex max-w-[210mm] flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm print:hidden">
        <div className="flex flex-wrap items-center gap-3">
          <Link to="/assets" className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900">
            <ArrowLeft className="h-4 w-4" /> Back to assets
          </Link>
          <span className="text-sm text-slate-500">
            {ids.length === 0
              ? 'No asset selected'
              : `${assets.length} sticker${assets.length === 1 ? '' : 's'} · ${sheets} A4 sheet${sheets === 1 ? '' : 's'} (${columns} × ${rows} per sheet · ${settings.paper.widthMm} × ${settings.paper.heightMm} mm)`}
          </span>
        </div>
        <Button onClick={() => window.print()} disabled={loading || assets.length === 0}>
          <Printer className="h-4 w-4" /> Print
        </Button>
      </div>

      {loading && (
        <div className="mx-auto max-w-[210mm] rounded-xl border border-slate-200 bg-white p-10 print:hidden">
          <Spinner label="Loading assets…" />
        </div>
      )}

      {!loading && preferredError && assets.length === 0 && (
        <div className="mx-auto max-w-[210mm] print:hidden">
          <ErrorState error={preferredError} />
        </div>
      )}

      {missing && !loading && (
        <div className="mx-auto mb-4 flex max-w-[210mm] items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 print:hidden">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {ids.length - assets.length} of the {ids.length} selected id{ids.length === 1 ? '' : 's'}{' '}
            could not be loaded (deleted, or not in your rooms) — those stickers were skipped.
          </span>
        </div>
      )}

      {!loading && assets.length === 0 && !preferredError && (
        <div className="mx-auto max-w-[210mm] rounded-xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-600 print:hidden">
          Nothing to print. Pick assets on the <Link to="/assets" className="text-brand-700 hover:underline">assets list</Link> and press
          “Print labels”.
        </div>
      )}

      {assets.length > 0 && (
        <QrLabelSheet className="labels-sheet" settings={settings}>
          {assets.map((a) => (
            <QrLabel
              key={a.id}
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
      )}

      <style>{`
        @media print {
          .labels-root { padding: 0 !important; }
        }
      `}</style>
    </div>
  )
}
