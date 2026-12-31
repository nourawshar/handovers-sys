/**
 * Move assignment — "zimmet devri".
 *
 * Step 1: the return side (condition of the phone, chat counts for both WhatsApps, notes).
 * Step 2: who receives it (employee + optional seat).
 * Submit: POST /assignments/:id/move — one call that closes the old handover through the real return
 * service and opens an identical one for the new employee (same phone, SIMs, WhatsApps, Bitrix,
 * chargers, accessories, photos; the counts from step 1 become the new handover baseline).
 * Result: two print links — the return receipt (old) and the handover receipt (new).
 */
import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ArrowRightLeft, FileText, Printer } from 'lucide-react'
import { useAssignmentReturnForm, useEmployees, useRooms } from '@/api/hooks'
import { api } from '@/api/client'
import { Button, ErrorState, Field, Input, PageHeader, Select, Spinner, Textarea } from '@/components/ui'
import { CONDITIONS } from '@/api/types'
import { conditionLabel } from '@/components/AssignmentLabels'

interface MoveResult {
  returned: { assignmentId: string; assignmentCode: string; employeeName: string | null }
  created: { assignmentId: string; assignmentCode: string; employeeName: string }
  copiedPhotos: number
}

export default function MoveAssignmentPage() {
  const { id } = useParams()
  const { t } = useTranslation(['assignments', 'common'])
  const { data, isLoading, isError, error, refetch } = useAssignmentReturnForm(id)
  const employees = useEmployees({ pageSize: 100 })
  const rooms = useRooms()

  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [condition, setCondition] = useState('GOOD')
  const [wa1Normal, setWa1Normal] = useState('')
  const [wa1Archived, setWa1Archived] = useState('')
  const [wa2Normal, setWa2Normal] = useState('')
  const [wa2Archived, setWa2Archived] = useState('')
  const [notes, setNotes] = useState('')
  const [employeeId, setEmployeeId] = useState('')
  const [seatName, setSeatName] = useState('')
  const [roomId, setRoomId] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [result, setResult] = useState<MoveResult | null>(null)

  if (isLoading) return <Spinner label={t('common:loading')} />
  if (isError || !data) return <ErrorState error={error} onRetry={() => refetch()} />

  const out = data.out
  const num = (v: string) => (v === '' ? undefined : Number(v))

  const submit = async () => {
    if (!employeeId) { setErr(t('move.pickEmployee')); return }
    setBusy(true); setErr(null)
    try {
      const ret: Record<string, unknown> = { condition }
      if (num(wa1Normal) !== undefined) ret.wa1ChatNormalCount = num(wa1Normal)
      if (num(wa1Archived) !== undefined) ret.wa1ChatArchivedCount = num(wa1Archived)
      if (num(wa2Normal) !== undefined) ret.wa2ChatNormalCount = num(wa2Normal)
      if (num(wa2Archived) !== undefined) ret.wa2ChatArchivedCount = num(wa2Archived)
      const body: Record<string, unknown> = {
        returnCondition: condition,
        returnNotes: notes.trim() || undefined,
        return: ret,
        targetEmployeeId: employeeId,
      }
      if (seatName.trim()) {
        body.targetWorkIdentity = { name: seatName.trim(), ...(roomId ? { roomId } : {}) }
      }
      const raw = (await api.post(`/assignments/${id}/move`, body)) as { data?: MoveResult } & Partial<MoveResult>
      const res = (raw?.data ?? raw) as MoveResult
      setResult(res)
      setStep(3)
    } catch (e) {
      const anyErr = e as { message?: string; key?: string }
      setErr(anyErr?.message ?? t('move.failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-3xl">
      <Link to={`/assignments/${id}`} className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('common:back')}
      </Link>
      <PageHeader title={t('move.title')} subtitle={t('move.subtitle')} />

      <div className="card p-5">
        <p className="mb-4 text-sm text-slate-600">
          <span className="font-mono font-semibold text-brand-700" dir="ltr">{data.assignmentCode}</span>
          {' · '}{out.employeeFullName}{out.workIdentityName ? ` · ${out.workIdentityName}` : ''}{' · '}
          <span dir="ltr">{out.assetCode}</span> {out.assetName}
        </p>

        {step === 1 && (
          <div className="space-y-4">
            <Field label={t('common:condition')} required>
              <Select value={condition} onChange={(e) => setCondition(e.target.value)}>
                {CONDITIONS.map((c) => <option key={c} value={c}>{conditionLabel(t, c)}</option>)}
              </Select>
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('field.chatsNormal', { which: 1 })}>
                <Input type="number" min={0} value={wa1Normal} onChange={(e) => setWa1Normal(e.target.value)} placeholder={String(out.wa1ChatNormalCount ?? '')} />
              </Field>
              <Field label={t('field.chatsArchived', { which: 1 })}>
                <Input type="number" min={0} value={wa1Archived} onChange={(e) => setWa1Archived(e.target.value)} placeholder={String(out.wa1ChatArchivedCount ?? '')} />
              </Field>
              <Field label={t('field.chatsNormal', { which: 2 })}>
                <Input type="number" min={0} value={wa2Normal} onChange={(e) => setWa2Normal(e.target.value)} placeholder={String(out.wa2ChatNormalCount ?? '')} />
              </Field>
              <Field label={t('field.chatsArchived', { which: 2 })}>
                <Input type="number" min={0} value={wa2Archived} onChange={(e) => setWa2Archived(e.target.value)} placeholder={String(out.wa2ChatArchivedCount ?? '')} />
              </Field>
            </div>
            <Field label={t('move.notes')}>
              <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
            </Field>
            <p className="text-xs text-slate-500">{t('move.countsHint')}</p>
            <div className="flex justify-end">
              <Button onClick={() => setStep(2)}><ArrowRightLeft className="h-4 w-4" /> {t('move.next')}</Button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <Field label={t('move.targetEmployee')} required>
              <Select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
                <option value="">—</option>
                {(employees.data?.items ?? []).map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
              </Select>
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('move.seatOptional')}>
                <Input value={seatName} onChange={(e) => setSeatName(e.target.value)} placeholder="john" />
              </Field>
              <Field label={t('common:room')}>
                <Select value={roomId} onChange={(e) => setRoomId(e.target.value)}>
                  <option value="">—</option>
                  {(rooms.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}
                </Select>
              </Field>
            </div>
            <p className="text-xs text-slate-500">{t('move.seatHint')}</p>
            {err && <p className="text-sm text-red-600">{err}</p>}
            <div className="flex justify-between">
              <Button variant="secondary" onClick={() => setStep(1)}>{t('common:back')}</Button>
              <Button onClick={submit} loading={busy} disabled={busy}>{t('move.confirm')}</Button>
            </div>
          </div>
        )}

        {step === 3 && result && (
          <div className="space-y-4">
            <p className="text-sm text-slate-900">{t('move.done', { from: result.returned.employeeName ?? '', to: result.created.employeeName })}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Link to={`/assignments/${result.returned.assignmentId}/return-receipt`}>
                <Button variant="secondary" className="w-full"><Printer className="h-4 w-4" /> {t('move.printReturn')}</Button>
              </Link>
              <Link to={`/assignments/${result.created.assignmentId}/receipt`}>
                <Button className="w-full"><FileText className="h-4 w-4" /> {t('move.printHandover')}</Button>
              </Link>
            </div>
            <div className="flex gap-3 text-sm">
              <Link to={`/assignments/${result.returned.assignmentId}/return-record`} className="text-brand-700 hover:underline">{t('move.viewReturnRecord')}</Link>
              <Link to={`/assignments/${result.created.assignmentId}`} className="text-brand-700 hover:underline">{t('move.viewNewAssignment')}</Link>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
