import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Printer } from 'lucide-react'
import { Button, PageHeader } from '@/components/ui'
import ScanPanel from '@/components/ScanPanel'
import LabelDesigner from '@/components/LabelDesigner'
import { LabelPrintModeSwitch } from '@/components/QrLabel'

/**
 * `/scan` — the standalone scanner. The same panel is embedded on the dashboard (Phase 11), so a
 * phone lands on the scanner without a detour; this route stays for bookmarks, deep links and the
 * nav item.
 *
 * Phase 12 FE-L: the label designer sits under the scanner (same column width, stacks on a phone),
 * so the person who just scanned a sticker is one scroll away from fixing what it prints.
 *
 * Phase 17 FE-17B: the bulk-print bar carries the same A4 / single-label switch as the labels page.
 * Both read one remembered choice (localStorage `hvs:label-print-mode`), so picking "Single label"
 * here is already in force when the labels page opens from the button beside it.
 */
export default function ScanPage() {
  const { t } = useTranslation(['scan', 'common'])
  return (
    <>
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      <ScanPanel heading={false} />

      <div className="mx-auto mt-6 flex max-w-3xl flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3">
        <div className="min-w-0">
          <p className="text-sm text-slate-600">{t('printingHint')}</p>
          <LabelPrintModeSwitch className="mt-2" />
        </div>
        <Link to="/assets/labels">
          <Button variant="secondary" size="sm">
            <Printer className="h-4 w-4" /> {t('bulkPrint')}
          </Button>
        </Link>
      </div>

      <div className="mx-auto mt-6 max-w-3xl">
        <LabelDesigner />
      </div>
    </>
  )
}
