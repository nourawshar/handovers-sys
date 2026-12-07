import QrCode from '@/components/QrCode'
import { cn } from '@/lib/utils'

/**
 * The 50 × 25 mm sticker (Phase 11 FE-Q1).
 *
 * Print geometry is exact and lives in ONE scoped stylesheet (`.qrl-*`), mounted only while a label
 * route is on screen:
 *   @page A4, margin 0 · 10 mm page margin · 3 columns × 10 rows · 50 × 25 mm cells · 1 mm gap
 * Inside a cell: 22 × 22 mm QR on the left with the code repeated in 5 pt underneath (the fallback
 * when a sticker is scratched); on the right the code in bold 8 pt, then the name (6.5 pt, max two
 * lines with ellipsis) and — for assets — the serial / IMEI in 6 pt.
 *
 * Nothing here depends on a hostname: the QR carries a `HVS1:…` token built from the record id.
 */

export type QrLabelVariant = 'asset' | 'assignment'

export interface QrLabelProps {
  /** `asset` prints name + serial/IMEI; `assignment` prints the employee, the date and the item count. */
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
  className?: string
}

/** One sticker. Rendered on the A4 sheet by `QrLabelSheet`. */
export default function QrLabel({ variant = 'asset', token, code, name, serial, date, itemCount, className }: QrLabelProps) {
  const isAssign = variant === 'assignment'
  const meta = isAssign
    ? [date, itemCount != null ? `${itemCount} item${itemCount === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ')
    : serial

  return (
    <div className={cn('qrl-sticker', isAssign && 'qrl-sticker--assign', className)} data-qr-kind={variant}>
      <div className="qrl-left">
        <QrCode value={token} size="22mm" className="qrl-qr" title={`${isAssign ? 'Assignment' : 'Asset'} QR ${code}`} />
        {/* Scratched-sticker fallback: the code again, tiny, right under the QR. */}
        <div className="qrl-under">{code}</div>
      </div>
      <div className="qrl-body">
        <div className="qrl-code">{code}</div>
        {name && <div className="qrl-name" title={name}>{name}</div>}
        {meta && <div className="qrl-meta" title={meta}>{meta}</div>}
      </div>
    </div>
  )
}

/**
 * The A4 sheet: screen preview + print page. Every rule is scoped under `.qrl-root`, so mounting a
 * label route never restyles an app screen (and `@page` only matters while printing this route).
 */
export function QrLabelSheet({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className="qrl-root">
      <div className={cn('qrl-sheet', className)}>{children}</div>
      <style>{LABEL_CSS}</style>
    </div>
  )
}

const LABEL_CSS = `
  /* Scoped to the label routes: .qrl-root wraps the sheet, nothing else in the app matches. */
  .qrl-root {
    background: #eef2f6;
    min-height: 100vh;
    padding: 8mm 0 16mm;
    color: #000;
  }
  .qrl-sheet {
    width: 210mm;
    min-height: 297mm;
    margin: 0 auto;
    padding: 10mm;
    box-sizing: border-box;
    background: #fff;
    box-shadow: 0 2px 12px rgb(15 23 42 / 0.14);
    display: grid;
    grid-template-columns: repeat(3, 50mm);
    grid-auto-rows: 25mm;
    gap: 1mm;
    align-content: start;
    justify-content: start;
    font-family: 'Helvetica Neue', Arial, system-ui, -apple-system, 'Segoe UI', sans-serif;
    color: #000;
  }

  .qrl-sticker {
    width: 50mm;
    height: 25mm;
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
    flex: 0 0 22mm;
    width: 22mm;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .qrl-qr {
    width: 22mm;
    height: 22mm;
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
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .qrl-sticker--assign .qrl-meta--assign {
    font-size: 5pt;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #334155;
  }

  @media print {
    /* The only unscoped rule: @page cannot be nested, and it exists only while this route is open. */
    @page { size: A4; margin: 0; }

    .qrl-root {
      background: #fff;
      min-height: 0;
      padding: 0;
    }
    .qrl-sheet {
      width: 210mm;
      min-height: 0;
      margin: 0;
      padding: 10mm;
      box-shadow: none;
      border-radius: 0;
    }
    .qrl-sticker { outline: none; }
    .qrl-root, .qrl-sheet, .qrl-code, .qrl-name, .qrl-meta, .qrl-under {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
  }
`
