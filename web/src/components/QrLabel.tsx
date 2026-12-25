import { Children, useRef, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { FileText, Sticker as StickerIcon } from 'lucide-react'
import QrCode from '@/components/QrCode'
import { cn } from '@/lib/utils'
import { LABEL_SETTINGS_DEFAULTS, normLabelSettings } from '@/api/hooks'
import type { Asset, LabelSettings } from '@/api/types'

/**
 * The sticker (Phase 11 FE-Q1, settings-driven since Phase 12 FE-L).
 *
 * Two variants, and BOTH follow the saved design (geometry, QR size, code-under-QR):
 *  - `asset`      — geometry, QR size and the printed lines all come from `LabelSettings`;
 *  - `assignment` — same geometry and QR size; only its CONTENT is its own (code, employee,
 *                   date · items). Before 5b06f08 it was frozen at 50 × 25 mm / 22 mm QR, which is
 *                   why a single assignment QR could not be printed on the configured stock.
 *
 * Print geometry lives in ONE stylesheet, built from the settings object and scoped under
 * `.qrl-root`, so mounting a label route never restyles an app screen and `@page` only matters while
 * a label route is open.
 *
 * Nothing here depends on a hostname: the QR carries a `HVS1:…` token built from the record id.
 */

export type QrLabelVariant = 'asset' | 'assignment'

/** One printed line of the sticker body. `code` is always first and stays bold. */
export interface LabelLine {
  text: string
  kind: 'code' | 'name' | 'serial' | 'imei' | 'custom'
}

export interface QrLabelProps {
  variant?: QrLabelVariant
  /** `HVS1:ASSET:<uuid>` or `HVS1:ASSIGN:<uuid>` — exactly the string encoded by the QR. */
  token: string
  /** Asset code (`PHN-000005`) or assignment code (`A-000001`). */
  code: string
  /** Asset name, or the employee full name for an assignment sticker. */
  name?: string | null
  /** Asset only: serial number or IMEI, when the record has one. */
  serial?: string | null
  /** Assignment only: the handover date, already formatted. */
  date?: string | null
  /** Assignment only: how many items the handover covers. */
  itemCount?: number | null
  /**
   * Asset only: the body lines in print order (code first). Built by `assetLabelLines` from the
   * asset + the settings, so the sheet and every preview agree. When omitted the sticker falls back
   * to `code` / `name` / `serial`.
   */
  lines?: LabelLine[]
  /**
   * Geometry, QR size and code-under-QR for BOTH variants. Missing or partially shaped settings fall
   * back to `LABEL_SETTINGS_DEFAULTS` (via `normLabelSettings`), so a sticker is never zero-sized
   * and a partial object never crashes the render.
   */
  settings?: LabelSettings
  className?: string
}

/** `null`/`''`/`0`-less values never produce a line — a sticker with an empty row looks broken. */
export function customValueText(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (Array.isArray(v)) {
    const parts = v.map((x) => customValueText(x)).filter((x): x is string => !!x)
    return parts.length ? parts.join(', ') : null
  }
  if (typeof v === 'object') return null
  const s = String(v).trim()
  return s ? s : null
}

/**
 * The lines an asset sticker prints, in the order the contract fixes:
 *   code (bold) → name → serial → IMEI → the selected custom columns in their category order.
 * A custom column is printed as `Label: value` so a technician can tell CPU from RAM; the three
 * built-ins stay bare values, exactly as they printed before Phase 12.
 */
export function assetLabelLines(asset: Asset, settings: LabelSettings): LabelLine[] {
  const f = settings.fields
  const lines: LabelLine[] = [{ text: asset.code, kind: 'code' }]
  if (f.name && asset.name) lines.push({ text: asset.name, kind: 'name' })
  if (f.serialNumber && asset.serialNumber) lines.push({ text: asset.serialNumber, kind: 'serial' })
  if (f.imei && asset.imei) lines.push({ text: asset.imei, kind: 'imei' })

  const selected = new Set(f.customKeys)
  if (selected.size === 0) return lines

  // The asset's own field definitions are already sorted by sortOrder then label (server side), so
  // walking them — not `customKeys` — gives "custom columns in their category order".
  const defs = asset.fieldDefinitions ?? []
  const values = asset.customFields ?? {}
  const emitted = new Set<string>()
  for (const def of defs) {
    if (!selected.has(def.key) || emitted.has(def.key)) continue
    const text = customValueText(values[def.key])
    if (!text) continue
    emitted.add(def.key)
    lines.push({ text: `${def.label || def.key}: ${text}`, kind: 'custom' })
  }
  // A key saved on the settings whose definition moved away still prints its value, labelled by key.
  for (const key of f.customKeys) {
    if (emitted.has(key)) continue
    const text = customValueText(values[key])
    if (!text) continue
    emitted.add(key)
    lines.push({ text: `${key}: ${text}`, kind: 'custom' })
  }
  return lines
}

/** One sticker. Rendered on the A4 sheet by `QrLabelSheet`, and alone in the designer's preview. */
export default function QrLabel({
  variant = 'asset', token, code, name, serial, date, itemCount, lines, settings, className,
}: QrLabelProps) {
  // Phase 13: only the QR's accessible title is chrome. Everything inside the sticker — code, name,
  // serial, the tiny code under the QR, `N items` on an assignment sticker — is print content and is
  // left byte-for-byte as it was.
  const { t } = useTranslation('assets')
  const isAssign = variant === 'assignment'
  const conf = settings ? normLabelSettings(settings) : LABEL_SETTINGS_DEFAULTS

  // The assignment sticker keeps its exact Phase 11 content: code, employee, date · items.
  const body: LabelLine[] = isAssign
    ? [
        { text: code, kind: 'code' },
        ...(name ? [{ text: name, kind: 'name' as const }] : []),
        ...(() => {
          const meta = [date, itemCount != null ? `${itemCount} item${itemCount === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ')
          return meta ? [{ text: meta, kind: 'custom' as const }] : []
        })(),
      ]
    : lines && lines.length > 0
      ? lines
      : [
          { text: code, kind: 'code' as const },
          ...(name ? [{ text: name, kind: 'name' as const }] : []),
          ...(serial ? [{ text: serial, kind: 'custom' as const }] : []),
        ]

  // Both variants now follow the saved design. An assignment sticker used to be frozen at 50 × 25 mm
  // with a 22 mm QR whatever the label settings said — which is why a single assignment QR could not
  // be printed on the configured stock. Its CONTENT (code, employee, date · items) is still its own.
  const codeUnderQr = conf.qr.codeUnderQr
  const qrMm = conf.qr.sizeMm

  return (
    <div className={cn('qrl-sticker', className)} data-qr-kind={variant} dir="ltr">
      <div className="qrl-left">
        <QrCode value={token} size={`${qrMm}mm`} className="qrl-qr" title={t(isAssign ? 'sticker.assignmentQrTitle' : 'sticker.assetQrTitle', { code })} />
        {/* Scratched-sticker fallback: the code again, tiny, right under the QR. */}
        {codeUnderQr && <div className="qrl-under">{code}</div>}
      </div>
      <div className="qrl-body">
        {body.map((l, i) => (
          <div
            key={`${l.kind}-${i}`}
            className={l.kind === 'code' ? 'qrl-code' : l.kind === 'name' ? 'qrl-name' : 'qrl-meta'}
            title={l.text}
          >
            {l.text}
          </div>
        ))}
      </div>
    </div>
  )
}

/* ---------- print mode (Phase 17 FE-17B) ---------- */

/**
 * How a label surface prints.
 *  - `a4`     — today's sheet: the saved grid (3 per row by default), chunked so a sheet is one page;
 *  - `single` — one sticker per page at the exact size from the label settings, for a barcode / label
 *               printer that feeds roll or fanfold stock (50 × 25 mm, 60 × 30 mm, …).
 *
 * The choice belongs to the MACHINE, not to the shared design: a label printer is plugged into one
 * PC, while `GET /settings/label` is the design every machine prints. So it lives in this browser's
 * `localStorage` under `hvs:label-print-mode` ('a4' when unset or storage is disabled).
 *
 * `QrLabelSheet` reads it itself instead of taking a prop, so every entry point — `/assets/labels`,
 * the assignment sticker route, the scan page — obeys the same remembered mode without plumbing.
 */
export type LabelPrintMode = 'a4' | 'single'

export const LABEL_PRINT_MODE_STORAGE_KEY = 'hvs:label-print-mode'

const printModeListeners = new Set<() => void>()

function subscribePrintMode(onChange: () => void): () => void {
  printModeListeners.add(onChange)
  const onStorage = (e: StorageEvent) => {
    if (e.key === LABEL_PRINT_MODE_STORAGE_KEY) onChange()
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  return () => {
    printModeListeners.delete(onChange)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }
}

/** The remembered mode, read straight from storage (the store's snapshot). */
export function readLabelPrintMode(): LabelPrintMode {
  try {
    return localStorage.getItem(LABEL_PRINT_MODE_STORAGE_KEY) === 'single' ? 'single' : 'a4'
  } catch {
    return 'a4'
  }
}

/** Persist the mode and notify every mounted label surface (and other tabs, via `storage`). */
export function writeLabelPrintMode(mode: LabelPrintMode): void {
  try {
    localStorage.setItem(LABEL_PRINT_MODE_STORAGE_KEY, mode)
  } catch {
    /* storage disabled (private mode, policy): the choice simply doesn't outlive the tab */
  }
  for (const listener of printModeListeners) listener()
}

/** `[mode, setMode]` — reactive across components, no context provider needed. */
export function useLabelPrintMode(): [LabelPrintMode, (mode: LabelPrintMode) => void] {
  const mode = useSyncExternalStore(subscribePrintMode, readLabelPrintMode, () => 'a4' as LabelPrintMode)
  return [mode, writeLabelPrintMode]
}

const PRINT_MODES: LabelPrintMode[] = ['a4', 'single']

/**
 * The A4 / single-label switch. It owns the stored choice, so the labels page and the scan page show
 * one state; the hint (`title`) says where the choice is kept.
 */
export function LabelPrintModeSwitch({ className }: { className?: string }) {
  const { t } = useTranslation('assets')
  const [mode, setMode] = useLabelPrintMode()
  const label = t('labels.printMode')
  const buttons = useRef<Partial<Record<LabelPrintMode, HTMLButtonElement | null>>>({})
  // A radiogroup is one tab stop: the active option holds tabIndex 0 and the arrow keys move the
  // selection (and focus) between the options, instead of both buttons living in the tab order.
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown'
    const backward = e.key === 'ArrowLeft' || e.key === 'ArrowUp'
    if (!forward && !backward) return
    e.preventDefault()
    const i = PRINT_MODES.indexOf(mode)
    const next = PRINT_MODES[(i + (forward ? 1 : -1) + PRINT_MODES.length) % PRINT_MODES.length]
    setMode(next)
    buttons.current[next]?.focus()
  }
  return (
    <div className={cn('flex flex-wrap items-center gap-2', className)} title={t('labels.printModeHint')}>
      <span className="text-sm text-slate-600">{label}</span>
      <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-1 rounded-lg bg-slate-100 p-0.5" onKeyDown={onKeyDown}>
        {PRINT_MODES.map((id) => {
          const active = mode === id
          const Icon = id === 'a4' ? FileText : StickerIcon
          return (
            <button
              key={id}
              ref={(el) => { buttons.current[id] = el }}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              data-testid={`label-print-mode-${id}`}
              onClick={() => setMode(id)}
              className={
                'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition ' +
                (active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900')
              }
            >
              <Icon className="h-3.5 w-3.5" />
              {id === 'a4' ? t('labels.printModeA4') : t('labels.printModeSingle')}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * One A4 sheet: screen preview + print page. Every rule is scoped under `.qrl-root`, so mounting a
 * label route never restyles an app screen (and `@page` only matters while printing this route).
 * `settings` shapes the grid; without it the sheet is the 50 × 25 · 3-per-row default.
 *
 * A sheet is ONE page. The caller chunks its stickers into pages of `stickersPerSheet()`, because a
 * single tall grid lets the browser break a row in half at the page boundary — the top of the QR on
 * page 2 got sliced. `breakAfter` puts the page break between sheets, never inside one.
 */
export function QrLabelSheet({
  children, settings, className, breakAfter = false,
}: { children: React.ReactNode; settings?: LabelSettings; className?: string; breakAfter?: boolean }) {
  const conf = settings ? normLabelSettings(settings) : LABEL_SETTINGS_DEFAULTS
  const [mode] = useLabelPrintMode()

  // Single-label mode: the page IS the sticker, so there is no sheet wrapper, no grid and nothing to
  // chunk — every child gets its own page at the size the settings name (`@page` is emitted by
  // `labelCss`, from the same numbers). `breakAfter` is meaningless here: each page breaks by itself.
  if (mode === 'single') {
    return (
      <div className="qrl-root qrl-root--single" dir="ltr">
        {Children.toArray(children).map((sticker, i) => (
          <div key={i} className="qrl-single-page">{sticker}</div>
        ))}
        <style>{labelCss(conf, 'single')}</style>
      </div>
    )
  }

  return (
    // `dir="ltr"`: a sheet is physical print geometry, not text. An Arabic session must not mirror it.
    <div className="qrl-root" dir="ltr">
      <div className={cn('qrl-sheet', breakAfter && 'qrl-sheet--page', className)}>{children}</div>
      <style>{labelCss(conf)}</style>
    </div>
  )
}

/** A single sticker at 1:1 mm (the designer's preview): same stylesheet, no sheet chrome. */
export function QrLabelPreviewFrame({ children, settings, className }: { children: React.ReactNode; settings: LabelSettings; className?: string }) {
  return (
    <div className={cn('qrl-root qrl-root--inline', className)} dir="ltr">
      {children}
      <style>{labelCss(settings)}</style>
    </div>
  )
}

/* ---------- geometry ---------- */

const A4_W = 210
const A4_H = 297

/** Rows of stickers an A4 page holds with this paper + margin + gap. */
export function labelRowsPerSheet(s: LabelSettings): number {
  const { heightMm: h, gapMm: gap, marginMm: margin } = s.paper
  if (h <= 0) return 0
  return Math.max(0, Math.floor((A4_H - 2 * margin + gap) / (h + gap)))
}

/** Columns that actually fit the page width (never more than `columns`). */
export function labelColumnsPerSheet(s: LabelSettings): number {
  const { widthMm: w, gapMm: gap, marginMm: margin, columns } = s.paper
  if (w <= 0) return 0
  return Math.min(Math.max(1, Math.floor(columns)), Math.max(0, Math.floor((A4_W - 2 * margin + gap) / (w + gap))))
}

/** Stickers on one A4 page (rows × columns) — 30 for the default 50 × 25 · 3 per row. */
export function stickersPerSheet(s: LabelSettings): number {
  return Math.max(1, labelRowsPerSheet(s) * labelColumnsPerSheet(s))
}

/**
 * The stylesheet, built from the settings object. Numbers are interpolated (mm), never rounded, so
 * what the screen shows is what the printer gets.
 *
 * `mode` only changes what the page IS: `a4` (default, unchanged since Phase 12) prints one sheet per
 * page; `single` prints one sticker per page and emits `@page { size: <w>mm <h>mm; margin: 0 }` from
 * the settings, so a 50 × 25 label printer gets a 50 × 25 page instead of a stretched A4 one.
 */
export function labelCss(settings: LabelSettings, mode: LabelPrintMode = 'a4'): string {
  // Normalized here too: the stylesheet is the other exit to the printer, and a partially shaped
  // object must produce the defaults, never `width: undefinedmm`.
  const s = normLabelSettings(settings)
  const { widthMm: w, heightMm: h, columns, gapMm: gap, marginMm: margin } = s.paper
  const qr = s.qr.sizeMm
  // The page size is the settings' own paper — never a constant, so 60 × 30 mm prints 60 × 30 mm.
  const pageRule = mode === 'single'
    ? `@page { size: ${w}mm ${h}mm; margin: 0; }`
    : `@page { size: A4; margin: 0; }`
  // Single mode: one page per sticker. No sheet box, no grid, no row/gap maths.
  const singleScreen = mode === 'single' ? `
  .qrl-root--single {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6mm;
  }
  .qrl-single-page {
    width: ${w}mm;
    height: ${h}mm;
    overflow: hidden;
    background: #fff;
    box-shadow: 0 2px 12px rgb(15 23 42 / 0.14);
    break-inside: avoid;
    page-break-inside: avoid;
    font-family: 'Helvetica Neue', Arial, system-ui, -apple-system, 'Segoe UI', sans-serif;
    color: #000;
  }
` : ''
  const singlePrint = mode === 'single' ? `
    .qrl-root--single { display: block; }
    .qrl-single-page {
      width: ${w}mm;
      height: ${h}mm;
      overflow: hidden;
      box-shadow: none;
      border-radius: 0;
      break-after: page;
      page-break-after: always;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .qrl-single-page:last-child { break-after: auto; page-break-after: auto; }
` : ''
  return `
  /* Scoped to the label surfaces: .qrl-root wraps the sheet (or the designer's preview). */
  .qrl-root {
    background: #eef2f6;
    min-height: 100vh;
    padding: 8mm 0 16mm;
    color: #000;
    /* Print geometry is direction-neutral: pinned LTR even when <html dir="rtl"> (Phase 13). */
    direction: ltr;
  }
  /* Inline preview: the designer shows a sticker, not a page. */
  .qrl-root--inline {
    min-height: 0;
    padding: 0;
    background: transparent;
  }
  .qrl-sheet {
    width: ${A4_W}mm;
    min-height: ${A4_H}mm;
    margin: 0 auto;
    padding: ${margin}mm;
    box-sizing: border-box;
    background: #fff;
    box-shadow: 0 2px 12px rgb(15 23 42 / 0.14);
    display: grid;
    grid-template-columns: repeat(${columns}, ${w}mm);
    grid-auto-rows: ${h}mm;
    gap: ${gap}mm;
    align-content: start;
    justify-content: start;
    font-family: 'Helvetica Neue', Arial, system-ui, -apple-system, 'Segoe UI', sans-serif;
    color: #000;
  }

  .qrl-sticker {
    width: ${w}mm;
    height: ${h}mm;
    box-sizing: border-box;
    padding: 0.4mm 1mm;
    display: flex;
    align-items: flex-start;
    gap: 1mm;
    overflow: hidden;
    background: #fff;
    color: #000;
    /* Screen-only cut guide; removed for print. */
    outline: 0.2mm dashed #cbd5e1;
    outline-offset: -0.2mm;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .qrl-left {
    flex: 0 0 ${qr}mm;
    width: ${qr}mm;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .qrl-qr {
    width: ${qr}mm;
    height: ${qr}mm;
    display: block;
  }
  .qrl-under {
    margin-top: 0.2mm;
    font-size: 5pt;
    line-height: 1.05;
    letter-spacing: 0.02em;
    text-align: center;
    white-space: nowrap;
    font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  }

  .qrl-body {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.3mm;
    padding-top: 0.4mm;
  }
  .qrl-code {
    font-size: 8pt;
    font-weight: 700;
    line-height: 1.15;
    letter-spacing: 0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .qrl-name {
    font-size: 6.5pt;
    line-height: 1.15;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .qrl-meta {
    font-size: 6pt;
    line-height: 1.15;
    /* Two lines like .qrl-name: on a 38 × 21.5 mm sticker the body column is only ~23 mm wide and a
       one-line meta ("25 Dec 2026 · 2 items") ellipsized to "2 ite…". Clamped, never clipped mid-line. */
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }

${singleScreen}
  /* @page must be top-level: nested inside @media print every browser drops it, which is why the
     label printer used to receive an A4 page. It is scoped by the route that mounts this stylesheet. */
  ${pageRule}
  @media print {
${singlePrint}
    .qrl-root {
      background: #fff;
      min-height: 0;
      padding: 0;
    }
    .qrl-root--inline { display: none; }
    .qrl-sheet {
      width: ${A4_W}mm;
      min-height: 0;
      height: ${A4_H}mm;          /* one sheet = one page: never let content flow into the next */
      overflow: hidden;
      margin: 0;
      padding: ${margin}mm;
      box-shadow: none;
      border-radius: 0;
    }
    .qrl-sheet--page { break-after: page; page-break-after: always; }
    .qrl-sheet--page:last-child { break-after: auto; page-break-after: auto; }
    .qrl-sticker { outline: none; }
    .qrl-root, .qrl-sheet, .qrl-code, .qrl-name, .qrl-meta, .qrl-under {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
  }
`
}
