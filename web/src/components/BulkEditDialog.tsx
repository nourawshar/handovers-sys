import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, CheckCircle2, Pencil, X } from 'lucide-react'
import { useBulkEditAssets, useRooms } from '@/api/hooks'
import type { BulkEditPatch, BulkEditResult } from '@/api/types'
import { CONDITIONS } from '@/api/types'
import { Button, Field, SearchableSelect, Select } from '@/components/ui'
import { errorText } from '@/api/client'
import { useEnum } from '@/pages/assets/assetUi'

/**
 * Phase 15 FE-A — "Edit N assets" from the asset list's selection bar.
 *
 * One patch over the ticked assets, and the same rule the server enforces: a field you do NOT touch
 * is left out of the patch entirely, so a value you never looked at can never be overwritten. The
 * dialog only offers what a hand edit may set — no `ASSIGNED` (a handover owns it) and no `RETURNED`
 * (the route's own enum refuses it) — and it lists exactly what will change before you commit.
 *
 * After saving it stays open on the outcome: how many changed, how many already held the values, and
 * every asset the server refused with its reason. The list behind it is refreshed by the hook, and the
 * caller clears the selection, so a second save cannot repeat the first.
 */

/** The statuses the bulk route accepts, minus `ASSIGNED` (the handover flow owns that one). */
const BULK_STATUSES = ['AVAILABLE', 'IN_REPAIR', 'DISPOSED'] as const

interface Props {
  /** A snapshot of the selected ids — the caller may clear its selection while this stays open. */
  ids: string[]
  onClose: () => void
  /** Called once, after a successful save (the caller clears the selection and shows a banner). */
  onSaved: (result: BulkEditResult) => void
}

export default function BulkEditDialog({ ids, onClose, onSaved }: Props) {
  const { t } = useTranslation(['bulk', 'common'])
  const enumText = useEnum()
  const rooms = useRooms()
  const bulk = useBulkEditAssets()

  /** `''` means "leave unchanged" for every field — that is the default for all three. */
  const [roomId, setRoomId] = useState('')
  const [clearRoom, setClearRoom] = useState(false)
  const [condition, setCondition] = useState('')
  const [status, setStatus] = useState('')
  const [result, setResult] = useState<BulkEditResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Escape closes — but never while the save is in flight (that would hide its outcome).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !bulk.isPending) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, bulk.isPending])

  // Only the fields the operator actually chose go into the patch.
  const patch: BulkEditPatch = {}
  if (clearRoom) patch.roomId = null
  else if (roomId) patch.roomId = roomId
  if (condition) patch.condition = condition as BulkEditPatch['condition']
  if (status) patch.status = status as BulkEditPatch['status']

  const roomCode = rooms.data?.find((r) => r.id === roomId)?.code ?? roomId
  const summary: { key: 'room' | 'condition' | 'status'; value: string }[] = []
  if (clearRoom) summary.push({ key: 'room', value: t('edit.noRoomValue') })
  else if (roomId) summary.push({ key: 'room', value: roomCode })
  if (condition) summary.push({ key: 'condition', value: enumText('condition', condition) })
  if (status) summary.push({ key: 'status', value: enumText('status', status) })

  const submit = async () => {
    if (!summary.length) return
    setError(null)
    try {
      const res = await bulk.mutateAsync({ ids, patch })
      setResult(res)
      onSaved(res)
    } catch (err) {
      setError(errorText(err, t))
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:p-8"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bulk-edit-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !bulk.isPending) onClose()
      }}
    >
      <div className="card w-full max-w-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 id="bulk-edit-title" className="text-base font-semibold text-slate-900">
              {t('edit.title', { count: ids.length })}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">{t('edit.subtitle')}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={bulk.isPending}
            aria-label={t('common:close')}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {result ? (
          <div className="space-y-4 px-5 py-4">
            <div className="flex items-start gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
              <div className="text-sm text-emerald-900">
                <p className="font-medium">{t('edit.updated', { count: result.updated })}</p>
                {result.unchanged > 0 && (
                  <p className="mt-0.5 text-xs">{t('edit.unchanged', { count: result.unchanged })}</p>
                )}
              </div>
            </div>

            {result.skipped.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5">
                <p className="flex items-center gap-2 text-sm font-medium text-amber-900">
                  <AlertTriangle className="h-4 w-4 shrink-0" /> {t('edit.skippedTitle', { count: result.skipped.length })}
                </p>
                <p className="mt-1 text-xs text-amber-800">{t('edit.skippedHint')}</p>
                <ul className="mt-2 space-y-2">
                  {result.skipped.map((row) => (
                    <li key={row.id} className="text-xs text-amber-900">
                      <span className="font-mono font-semibold" dir="ltr">{row.code}</span> — {row.name}
                      <span className="mt-0.5 block text-amber-800">{row.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex justify-end">
              <Button onClick={onClose}>{t('common:close')}</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 px-5 py-4">
            <div>
              <Field label={t('common:room')}>
                <SearchableSelect
                  options={(rooms.data ?? []).map((r) => ({ value: r.id, label: r.code }))}
                  value={clearRoom ? '' : roomId}
                  onChange={(v) => {
                    setRoomId(v)
                    if (v) setClearRoom(false)
                  }}
                  placeholder={t('edit.searchRoom')}
                  selectPlaceholder={t('edit.leaveUnchanged')}
                  notFound={t('common:notFound')}
                  disabled={clearRoom || bulk.isPending}
                />
              </Field>
              <label className="mt-2 flex items-center gap-2 text-xs text-slate-600">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                  checked={clearRoom}
                  disabled={bulk.isPending}
                  onChange={(e) => {
                    setClearRoom(e.target.checked)
                    if (e.target.checked) setRoomId('')
                  }}
                />
                {t('edit.clearRoom')}
              </label>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('common:condition')}>
                <Select
                  value={condition}
                  onChange={(e) => setCondition(e.target.value)}
                  disabled={bulk.isPending}
                  aria-label={t('common:condition')}
                >
                  <option value="">{t('edit.leaveUnchanged')}</option>
                  {CONDITIONS.map((c) => (
                    <option key={c} value={c}>{enumText('condition', c)}</option>
                  ))}
                </Select>
              </Field>
              <Field label={t('common:status')} hint={t('edit.statusHint')}>
                <Select
                  value={status}
                  onChange={(e) => setStatus(e.target.value)}
                  disabled={bulk.isPending}
                  aria-label={t('common:status')}
                >
                  <option value="">{t('edit.leaveUnchanged')}</option>
                  {BULK_STATUSES.map((s) => (
                    <option key={s} value={s}>{enumText('status', s)}</option>
                  ))}
                </Select>
              </Field>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{t('edit.summaryTitle')}</p>
              {summary.length === 0 ? (
                <p className="mt-1 text-sm text-slate-500">{t('edit.summaryEmpty')}</p>
              ) : (
                <>
                  <ul className="mt-1.5 space-y-1">
                    {summary.map((row) => (
                      <li key={row.key} className="text-sm text-slate-800">
                        <span className="font-medium">{t(`common:${row.key}`)}</span>
                        <span className="mx-1.5 text-slate-400">→</span>
                        <span>{row.value}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-1.5 text-xs text-slate-500">{t('edit.appliesTo', { count: ids.length })}</p>
                </>
              )}
            </div>

            {error && (
              <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{error}</p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={onClose} disabled={bulk.isPending}>{t('common:cancel')}</Button>
              <Button onClick={submit} loading={bulk.isPending} disabled={summary.length === 0}>
                <Pencil className="h-4 w-4" /> {t('edit.save', { count: ids.length })}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
