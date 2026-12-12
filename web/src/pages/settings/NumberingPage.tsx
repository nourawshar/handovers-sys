import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ShieldAlert } from 'lucide-react'
import { ApiError, api, errorText } from '@/api/client'
import { unwrap } from '@/api/normalize'
import { Badge, Button, Dialog, EmptyState, Input, PageHeader, Spinner, TableWrap } from '@/components/ui'
import { useAuthStore } from '@/store/auth'
import { isAdmin as isAdminUser } from '@/lib/permissions'
import { FailState, type TFn } from './settingsUi'

/**
 * Phase 23 FE-23 — Settings → Numbering.
 *
 * The panel behind `GET/POST /admin/numbering` (BE-23B): one row per code prefix with the highest
 * code in use, the value the next `nextval()` will hand out, how many rows carry the prefix, and an
 * inline "set next" box. The number typed IS the number the next record gets (`setval(..., false)` on
 * the server), so the confirm spells the outcome out in the prefix's own code — "the next ADP created
 * will be ADP-000091" — instead of talking about a counter.
 *
 * A set at or below the highest code in use is refused (409) so a printed sticker can never be
 * reused; the server's ceiling travels in `details.max` and is what the row prints, not a generic
 * error. Nothing is renumbered: that is the note at the top of the page.
 *
 * ADMIN only, exactly like Settings → Backup / Import / Clean up: a non-admin who reaches the URL
 * gets the page and a translated reason instead of a silent redirect.
 */

/** One `GET /admin/numbering` row: `next` is what the next created code's number will be. */
interface NumberingRow {
  prefix: string
  next: number
  lastUsed: number
  items: number
}

const QUERY_KEY = ['admin', 'numbering'] as const

/** `ADP` + 91 → `ADP-000091` — the padding the server uses (six digits, never truncated). */
const asCode = (prefix: string, n: number) => `${prefix}-${String(n).padStart(6, '0')}`

/** The `409` ceiling out of the server body (`{ error: { details: { prefix, max, requested } } }`). */
function conflictMax(err: unknown): number | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null
  const body = err.details as { error?: { details?: { max?: unknown } }; details?: { max?: unknown } } | undefined
  const max = body?.error?.details?.max ?? body?.details?.max
  return typeof max === 'number' && Number.isFinite(max) ? max : null
}

/** The row's own sentence for a failure: a 409 prints the server's highest code, anything else `errorText`. */
function rowErrorText(t: TFn, prefix: string, err: unknown): string {
  const max = conflictMax(err)
  if (max !== null) return t('numbering.aboveInUse', { prefix, highest: asCode(prefix, max), max })
  return errorText(err, t)
}

function NumberingScreen() {
  const { t } = useTranslation(['settings', 'common'])
  const qc = useQueryClient()
  const rows = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async (): Promise<NumberingRow[]> => (unwrap(await api.get('/admin/numbering')) as NumberingRow[]) ?? [],
  })
  const save = useMutation({
    mutationFn: async ({ prefix, next }: { prefix: string; next: number }) => {
      const raw = await api.post(`/admin/numbering/${encodeURIComponent(prefix)}`, { next })
      return unwrap(raw) as NumberingRow
    },
    onSettled: () => qc.invalidateQueries({ queryKey: QUERY_KEY }),
  })

  /** Typed-but-not-saved value per prefix; absent = the row's own `next`. */
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [rowError, setRowError] = useState<Record<string, string>>({})
  const [notice, setNotice] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<{ prefix: string; next: number } | null>(null)

  const clearRowError = (prefix: string) =>
    setRowError((prev) => {
      if (!(prefix in prev)) return prev
      const next = { ...prev }
      delete next[prefix]
      return next
    })

  /** Validate the typed number, then ask — the POST only runs from the dialog. */
  const ask = (prefix: string, raw: string) => {
    setNotice(null)
    const value = raw.trim() === '' ? NaN : Number(raw)
    if (!Number.isInteger(value) || value < 1) {
      setRowError((prev) => ({ ...prev, [prefix]: t('numbering.invalid') }))
      return
    }
    clearRowError(prefix)
    setConfirm({ prefix, next: value })
  }

  const apply = async () => {
    if (!confirm) return
    const { prefix, next } = confirm
    setConfirm(null)
    setNotice(null)
    clearRowError(prefix)
    try {
      await save.mutateAsync({ prefix, next })
      setDrafts((prev) => {
        const copy = { ...prev }
        delete copy[prefix]
        return copy
      })
      setNotice(t('numbering.saved', { prefix, code: asCode(prefix, next) }))
    } catch (err) {
      setRowError((prev) => ({ ...prev, [prefix]: rowErrorText(t, prefix, err) }))
    }
  }

  return (
    <>
      <PageHeader title={t('numbering.title')} subtitle={t('numbering.subtitle')} />

      {/* The one thing the owner must know before touching a number. */}
      <div className="mb-5 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-500/30 dark:bg-amber-500/10">
        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
        <div>
          <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">{t('numbering.noteTitle')}</p>
          <p className="mt-1 text-sm text-amber-800 dark:text-amber-200/90">{t('numbering.noteBody')}</p>
        </div>
      </div>

      {notice && (
        <p role="status" className="mb-4 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
          {notice}
        </p>
      )}

      {rows.isLoading ? (
        <Spinner label={t('common:loading')} />
      ) : rows.isError ? (
        <FailState error={rows.error} onRetry={() => rows.refetch()} />
      ) : !rows.data?.length ? (
        <div className="card">
          <EmptyState title={t('numbering.empty')} hint={t('numbering.emptyHint')} />
        </div>
      ) : (
        <div className="card overflow-hidden">
          <TableWrap>
            <thead className="bg-slate-50">
              <tr>
                <th className="th">{t('numbering.prefix')}</th>
                <th className="th">{t('numbering.lastUsed')}</th>
                <th className="th">{t('numbering.next')}</th>
                <th className="th text-end">{t('numbering.items')}</th>
                <th className="th">{t('numbering.setNext')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.data.map((row) => {
                const draft = drafts[row.prefix] ?? String(row.next)
                const pending = save.isPending && save.variables?.prefix === row.prefix
                const typed = Number(draft.trim())
                const changed = draft.trim() !== '' && Number.isInteger(typed) && typed !== row.next
                const err = rowError[row.prefix]
                return (
                  <tr key={row.prefix}>
                    <td className="td">
                      <span className="inline-flex items-center gap-2">
                        <span className="code text-xs font-semibold">{row.prefix}</span>
                        {row.prefix === 'A' && <Badge tone="violet">{t('numbering.assignmentPrefix')}</Badge>}
                      </span>
                    </td>
                    <td className="td code text-xs">{row.lastUsed > 0 ? asCode(row.prefix, row.lastUsed) : t('numbering.noneYet')}</td>
                    <td className="td">
                      <span className="code text-xs">{asCode(row.prefix, row.next)}</span>
                      {row.lastUsed > 0 && row.next <= row.lastUsed && (
                        <p className="mt-1 max-w-[16rem] text-[11px] font-medium text-amber-700 dark:text-amber-400">
                          {t('numbering.behindHighest', { prefix: row.prefix, highest: asCode(row.prefix, row.lastUsed), max: row.lastUsed })}
                        </p>
                      )}
                    </td>
                    <td className="td text-end text-xs text-slate-500">{row.items}</td>
                    <td className="td">
                      <form
                        className="flex flex-wrap items-center gap-2"
                        onSubmit={(e) => { e.preventDefault(); ask(row.prefix, draft) }}
                      >
                        <Input
                          type="number"
                          min={1}
                          step={1}
                          inputMode="numeric"
                          dir="ltr"
                          className="w-24 font-mono text-xs"
                          value={draft}
                          onChange={(e) => { setDrafts((prev) => ({ ...prev, [row.prefix]: e.target.value })); clearRowError(row.prefix); setNotice(null) }}
                          aria-label={t('numbering.setNextAria', { prefix: row.prefix })}
                          invalid={!!err}
                          disabled={pending}
                        />
                        <Button type="submit" size="sm" variant="secondary" loading={pending} disabled={!changed}>
                          {t('numbering.apply')}
                        </Button>
                        {err && <p role="alert" className="basis-full text-xs font-medium text-red-600 dark:text-red-400">{err}</p>}
                      </form>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </TableWrap>
        </div>
      )}

      {confirm && (
        <Dialog
          title={t('numbering.confirmTitle', { prefix: confirm.prefix })}
          onClose={() => setConfirm(null)}
          onSubmit={(e) => { e.preventDefault(); void apply() }}
          footer={<>
            <Button type="button" variant="secondary" onClick={() => setConfirm(null)}>{t('common:cancel')}</Button>
            <Button type="submit" variant="primary" loading={save.isPending}>{t('numbering.confirmAction', { code: asCode(confirm.prefix, confirm.next) })}</Button>
          </>}
        >
          <div className="grid gap-3 text-sm text-slate-700">
            <p>
              <Trans
                ns="settings"
                i18nKey="numbering.confirmBody"
                values={{ prefix: confirm.prefix, code: asCode(confirm.prefix, confirm.next) }}
                components={{ code: <span dir="ltr" className="code rounded bg-slate-100 px-1 font-semibold text-slate-900 dark:bg-slate-800 dark:text-slate-100" /> }}
              />
            </p>
            <p className="text-xs text-slate-500">{t('numbering.confirmNote')}</p>
          </div>
        </Dialog>
      )}
    </>
  )
}

/** A non-admin who followed a bookmark to /settings/numbering: the page says why instead of redirecting. */
export default function NumberingPage() {
  const { t } = useTranslation('settings')
  const user = useAuthStore((s) => s.user)
  if (!isAdminUser(user)) {
    return (
      <>
        <PageHeader title={t('numbering.title')} subtitle={t('numbering.subtitle')} />
        <div className="card flex items-start gap-3 px-5 py-6">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            <p className="text-sm font-semibold text-slate-900">{t('numbering.adminOnlyTitle')}</p>
            <p className="mt-1 text-sm text-slate-600">{t('numbering.adminOnlyBody')}</p>
          </div>
        </div>
      </>
    )
  }
  return <NumberingScreen />
}
