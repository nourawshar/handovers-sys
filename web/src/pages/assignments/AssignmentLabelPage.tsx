import { useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Printer } from 'lucide-react'
import { useAssignmentDetail, useLabelSettings } from '@/api/hooks'
import QrLabel, { LabelPrintModeSwitch, QrLabelSheet } from '@/components/QrLabel'
import { assignmentToken } from '@/lib/qr'
import { useSmartBack } from '@/lib/back'
import { Button, ErrorState, Spinner } from '@/components/ui'
import { printDate } from '@/components/AssignmentLabels'

/**
 * `/assignments/:id/label` — one sticker for a handover (Phase 11 FE-Q1). Its geometry, QR size and
 * code-under-QR follow the saved `LabelSettings` exactly like an asset sticker (since 5b06f08).
 *
 * Mounted outside the app layout so the sidebar/header never print. The QR carries
 * `HVS1:ASSIGN:<assignment uuid>`; the sticker repeats the assignment code, the employee and the
 * date, plus how many items the handover covers. The sheet itself is a physical document: it stays
 * LTR and keeps its own wording; only the page chrome (links, hint, button) is translated.
 *
 * Back is a history POP (`useSmartBack`), not a `<Link>` push: the only in-app way in is the
 * assignment detail page, and pushing it back made the two screens alternate and grow the stack one
 * entry per visit (`/assignments/:id` → `/label` → `/assignments/:id` → browser Back → `/label` …).
 * Opened directly (bookmark, refresh) the pop is unavailable and the page replaces itself with the
 * assignment it belongs to. The error-state back uses the same rule, falling back to the filtered
 * assignments list instead of a bare `/assignments`.
 */
export default function AssignmentLabelPage() {
  const { t } = useTranslation(['assignments', 'common'])
  const { id } = useParams()
  const { data, isLoading, isError, error, refetch } = useAssignmentDetail(id)
  const settings = useLabelSettings()
  const backToAssignment = useSmartBack(`/assignments/${id ?? ''}`)
  const backToAssignments = useSmartBack('/assignments')

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-100 px-4 py-10">
        <div className="mx-auto max-w-[210mm] rounded-xl border border-slate-200 bg-white p-10">
          <Spinner label={t('label.loading')} />
        </div>
      </div>
    )
  }
  if (isError || !data) {
    return (
      <div className="min-h-screen bg-slate-100 px-4 py-10">
        <div className="mx-auto max-w-3xl">
          <ErrorState error={error} onRetry={() => refetch()} />
          <button
            type="button"
            onClick={backToAssignments}
            className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
          >
            <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('common:back')}
          </button>
        </div>
      </div>
    )
  }

  const itemCount = data.items.length || data.itemCount || 1

  return (
    <div className="labels-root min-h-screen bg-slate-100 px-4 py-8 print:m-0 print:bg-white print:p-0">
      <div className="mx-auto mb-6 flex max-w-[210mm] flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm print:hidden">
        <button
          type="button"
          onClick={backToAssignment}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
        >
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('backToAssignment')}
        </button>
        <div className="flex items-center gap-3">
          <LabelPrintModeSwitch />
          <span className="hidden text-sm text-slate-500 sm:inline">{t('label.stickerHint')}</span>
          <Button onClick={() => window.print()}>
            <Printer className="h-4 w-4" /> {t('common:print')}
          </Button>
        </div>
      </div>

      {/* The sticker sheet never mirrors: it is printed and cut, not read on screen in a direction. */}
      <div dir="ltr">
        <QrLabelSheet className="labels-sheet" settings={settings}>
          <QrLabel
            variant="assignment"
            settings={settings}
            token={assignmentToken(data.id)}
            code={data.assignmentCode}
            name={data.employee?.fullName ?? 'Unassigned'}
            date={printDate(data.assignedAt)}
            itemCount={itemCount}
          />
        </QrLabelSheet>
      </div>

      <style>{`
        @media print {
          .labels-root { padding: 0 !important; }
        }
      `}</style>
    </div>
  )
}
