/**
 * `/assets/labels/template` — an EMPTY A4 sheet with the sticker outlines drawn where the real labels go.
 *
 * The clinic prints labels on plain paper, glues them onto this template at the marked places, then
 * feeds the template back through the laser so the toner lands on the label surface instead of fading
 * off the thermal paper. The grid is the SAME geometry the label sheet prints with (LabelSettings:
 * paper size, columns, gaps, margins), so a 70 × 37 mm · 3 × 8 preset gives exactly 24 boxes.
 *
 * It prints as one A4 page; the toolbar (Print / Save as PDF, back link) is screen-only.
 */
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Printer } from 'lucide-react'
import { useLabelSettings } from '@/api/hooks'
import { labelColumnsPerSheet, labelRowsPerSheet } from '@/components/QrLabel'
import { Button } from '@/components/ui'

export default function LabelTemplatePage() {
  const { t } = useTranslation(['assets', 'common'])
  const settings = useLabelSettings()
  const { widthMm: w, heightMm: h, gapMm: gap, marginMm: margin } = settings.paper
  const cols = Math.max(1, labelColumnsPerSheet(settings))
  const rows = Math.max(1, labelRowsPerSheet(settings))

  return (
    <div className="labels-root min-h-screen bg-slate-100 px-4 py-8 print:bg-white print:p-0">
      <div className="mx-auto mb-6 flex max-w-[210mm] flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm print:hidden">
        <Link
          to="/assets/labels"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
        >
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('labels.backToAssets')}
        </Link>
        <span className="text-sm text-slate-500">
          {t('labels.templateMeta', { cols, rows, count: cols * rows, w, h })}
        </span>
        <Button onClick={() => window.print()}>
          <Printer className="h-4 w-4" /> {t('common:print')}
        </Button>
      </div>

      <div className="mx-auto bg-white shadow-sm print:shadow-none" style={{ width: '210mm', height: '297mm', position: 'relative', overflow: 'hidden' }}>
        <div
          style={{
            position: 'absolute',
            inset: 0,
            padding: `${margin}mm`,
            display: 'flex',
            flexDirection: 'column',
            gap: `${gap}mm`,
            boxSizing: 'border-box',
          }}
        >
          {Array.from({ length: rows }, (_, r) => (
            <div key={r} style={{ display: 'flex', gap: `${gap}mm`, height: `${h}mm` }}>
              {Array.from({ length: cols }, (_, c) => {
                const n = r * cols + c + 1
                return (
                  <div
                    key={c}
                    style={{
                      width: `${w}mm`,
                      height: `${h}mm`,
                      boxSizing: 'border-box',
                      border: '0.3mm dashed #94a3b8',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: '#cbd5e1',
                      fontSize: '7pt',
                      fontFamily: 'Helvetica, Arial, sans-serif',
                    }}
                  >
                    {n}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>

      <style>{`
        @page { size: A4; margin: 0; }
        @media print {
          html, body { margin: 0; padding: 0; background: #fff; }
          .labels-root { padding: 0 !important; background: #fff !important; }
          .labels-root > div:first-child { display: none !important; }
        }
      `}</style>
    </div>
  )
}
