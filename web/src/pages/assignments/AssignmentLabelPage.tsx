import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Printer } from 'lucide-react'
import { useAssignmentDetail } from '@/api/hooks'
import QrLabel, { QrLabelSheet } from '@/components/QrLabel'
import { assignmentToken } from '@/lib/qr'
import { Button, ErrorState, Spinner } from '@/components/ui'
import { fmtDate } from '@/lib/utils'

/**
 * `/assignments/:id/label` — one 50 × 25 mm sticker for a handover (Phase 11 FE-Q1).
 *
 * Mounted outside the app layout so the sidebar/header never print. The QR carries
 * `HVS1:ASSIGN:<assignment uuid>`; the sticker repeats the assignment code, the employee and the
 * date, plus how many items the handover covers.
 */
export default function AssignmentLabelPage() {
  const { id } = useParams()
  const { data, isLoading, isError, error, refetch } = useAssignmentDetail(id)

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-100 px-4 py-10">
        <div className="mx-auto max-w-[210mm] rounded-xl border border-slate-200 bg-white p-10">
          <Spinner label="Loading assignment…" />
        </div>
      </div>
    )
  }
  if (isError || !data) {
    return (
      <div className="min-h-screen bg-slate-100 px-4 py-10">
        <div className="mx-auto max-w-3xl">
          <ErrorState error={error} onRetry={() => refetch()} />
          <Link to="/assignments" className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900">
            <ArrowLeft className="h-4 w-4" /> Back to assignments
          </Link>
        </div>
      </div>
    )
  }

  const itemCount = data.items.length || data.itemCount || 1

  return (
    <div className="labels-root min-h-screen bg-slate-100 px-4 py-8 print:m-0 print:bg-white print:p-0">
      <div className="mx-auto mb-6 flex max-w-[210mm] flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm print:hidden">
        <Link
          to={`/assignments/${data.id}`}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
        >
          <ArrowLeft className="h-4 w-4" /> Back to assignment
        </Link>
        <div className="flex items-center gap-3">
          <span className="hidden text-sm text-slate-500 sm:inline">50 × 25 mm sticker · one per sheet</span>
          <Button onClick={() => window.print()}>
            <Printer className="h-4 w-4" /> Print
          </Button>
        </div>
      </div>

      <QrLabelSheet className="labels-sheet">
        <QrLabel
          variant="assignment"
          token={assignmentToken(data.id)}
          code={data.assignmentCode}
          name={data.employee?.fullName ?? 'Unassigned'}
          date={fmtDate(data.assignedAt)}
          itemCount={itemCount}
        />
      </QrLabelSheet>

      <style>{`
        @media print {
          .labels-root { padding: 0 !important; }
        }
      `}</style>
    </div>
  )
}
