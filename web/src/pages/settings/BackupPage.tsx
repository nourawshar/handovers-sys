import { useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle, CheckCircle2, Eye, EyeOff, FileArchive, FileUp, HardDriveDownload, Loader2,
  RefreshCw, ShieldAlert,
} from 'lucide-react'
import { useBackupApply, useBackupPreview, useDepartments, useExportBackup, useRooms } from '@/api/hooks'
import type {
  BackupAction, BackupApplyResult, BackupDecisions, BackupDecisionVerb, BackupPreview, BackupPreviewRow,
  BackupScope,
} from '@/api/types'
import { ApiError, errorText, fieldErrorText } from '@/api/client'
import { useAuthStore } from '@/store/auth'
import { cn, fmtDate, fmtNum } from '@/lib/utils'
import { Badge, Button, Field, Input, PageHeader, Select, TableWrap } from '@/components/ui'

/**
 * Phase 14 FE-B — Settings → Backup.
 *
 * Two panels, both ADMIN-only: one encrypted `.hvsbackup` file leaves the browser (export), and the
 * same file can be read back record by record before anything is written (restore preview → apply).
 * Invariants this screen keeps:
 *  - the file is a real download (`POST` → blob → object URL → `<a download>`), never a link;
 *  - a restore is never applied blind: every row shows its proposed action and the owner's choice;
 *  - nothing is deleted — the confirm step says so, and `skip` is the default for a conflict;
 *  - the chosen file lives in component state, so an error never clears the picker;
 *  - every string comes from `t()` (namespace `backup`, en/tr/ar).
 */

/** The server's own restore order (parents before children) — the sections follow it. */
const ENTITY_ORDER = [
  'departments', 'rooms', 'categories', 'categoryFields', 'employees', 'accounts', 'workIdentities',
  'assets', 'customValues', 'phoneDetails', 'phoneAssignmentDetails', 'assignments', 'assignmentItems',
  'returnRecords', 'comparisonFields', 'timelineEntries', 'photos',
] as const

type EntityKey = (typeof ENTITY_ORDER)[number]

const isEntityKey = (key: string): key is EntityKey => (ENTITY_ORDER as readonly string[]).includes(key)

interface PreviewItem {
  entity: EntityKey
  row: BackupPreviewRow
}

const rowKey = (entity: string, id: string) => `${entity}:${id}`

/** What the server does when no decision is sent for this row (a conflict is never applied silently). */
const defaultVerb = (action: BackupAction): BackupDecisionVerb =>
  action === 'create' ? 'new' : action === 'update' ? 'update' : 'skip'

/** `new` on an existing record = keep it and add a second copy; a `create` row has nothing to update. */
const verbOptions = (action: BackupAction): BackupDecisionVerb[] =>
  action === 'create' ? ['new', 'skip'] : action === 'update' ? ['update', 'skip', 'new'] : ['skip', 'update', 'new']

const ACTION_TONE: Record<BackupAction, 'green' | 'blue' | 'amber'> = { create: 'green', update: 'blue', conflict: 'amber' }

/** Bytes → "412 KB". Digits stay Latin in every language (`fmtNum`). */
function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${fmtNum(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${fmtNum(Math.round(kb * 10) / 10)} KB`
  return `${fmtNum(Math.round((kb / 1024) * 10) / 10)} MB`
}

type StrengthLabel = 'Weak' | 'Fair' | 'Good' | 'Strong'

/** A hint, not a policy: the server only enforces the 8-character minimum. */
function scorePassphrase(value: string): { level: 1 | 2 | 3 | 4; label: StrengthLabel } {
  if (!value) return { level: 1, label: 'Weak' }
  let points = 0
  if (value.length >= 8) points += 1
  if (value.length >= 12) points += 1
  if (value.length >= 18) points += 1
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) points += 1
  if (/\d/.test(value)) points += 1
  if (/[^A-Za-z0-9]/.test(value)) points += 1
  if (points <= 1) return { level: 1, label: 'Weak' }
  if (points <= 3) return { level: 2, label: 'Fair' }
  if (points === 4) return { level: 3, label: 'Good' }
  return { level: 4, label: 'Strong' }
}

const STRENGTH_BAR = ['bg-red-500', 'bg-amber-500', 'bg-sky-500', 'bg-emerald-500']

/** Password box with the eye toggle both panels share. */
function SecretInput({ value, onChange, placeholder, autoComplete, invalid, reveal, onToggle, showLabel, hideLabel }: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  autoComplete: string
  invalid?: boolean
  reveal: boolean
  onToggle: () => void
  showLabel: string
  hideLabel: string
}) {
  return (
    <div className="relative">
      <Input
        type={reveal ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        className="pe-10"
        invalid={invalid}
      />
      <button
        type="button"
        onClick={onToggle}
        aria-label={reveal ? hideLabel : showLabel}
        title={reveal ? hideLabel : showLabel}
        className="absolute inset-y-0 end-0 flex items-center px-3 text-slate-500 hover:text-slate-800"
      >
        {reveal ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </button>
    </div>
  )
}

function ExportPanel() {
  const { t } = useTranslation(['backup', 'common'])
  const rooms = useRooms()
  const departments = useDepartments()
  const exportBackup = useExportBackup()

  const [passphrase, setPassphrase] = useState('')
  const [repeat, setRepeat] = useState('')
  const [reveal, setReveal] = useState(false)
  const [includePhotos, setIncludePhotos] = useState(true)
  const [includePasswords, setIncludePasswords] = useState(true)
  const [scopeMode, setScopeMode] = useState<'all' | 'rooms' | 'departments'>('all')
  const [roomIds, setRoomIds] = useState<string[]>([])
  const [departmentIds, setDepartmentIds] = useState<string[]>([])
  const [passError, setPassError] = useState<string | null>(null)
  const [scopeError, setScopeError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ filename: string; size: number } | null>(null)

  const strength = useMemo(() => scorePassphrase(passphrase), [passphrase])

  const toggleId = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])

  const submit = async () => {
    setError(null)
    setPassError(null)
    setScopeError(null)
    setResult(null)
    if (passphrase.length < 8) { setPassError(t('export.errorTooShort')); return }
    if (passphrase !== repeat) { setPassError(t('export.errorMismatch')); return }

    let scope: BackupScope
    if (scopeMode === 'all') {
      scope = { all: true }
    } else if (scopeMode === 'rooms') {
      if (!roomIds.length) { setScopeError(t('export.errorNoRooms')); return }
      scope = { roomIds }
    } else {
      if (!departmentIds.length) { setScopeError(t('export.errorNoDepartments')); return }
      scope = { departmentIds }
    }

    try {
      // The hook fetches the blob and starts the browser download; it hands back name + size.
      const file = await exportBackup.mutateAsync({ passphrase, includePhotos, includePasswords, scope })
      setResult({ filename: file.filename, size: file.size })
    } catch (err) {
      setError(errorText(err, t))
    }
  }

  const scopes = [
    { mode: 'all' as const, label: t('export.scopeAll'), hint: t('export.scopeAllHint') },
    { mode: 'rooms' as const, label: t('export.scopeRooms'), hint: t('export.scopeRoomsHint') },
    { mode: 'departments' as const, label: t('export.scopeDepartments'), hint: t('export.scopeDepartmentsHint') },
  ]

  const busy = exportBackup.isPending

  return (
    <section className="card">
      <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
          <HardDriveDownload className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-900">{t('export.title')}</h2>
          <p className="mt-0.5 text-sm text-slate-500">{t('export.subtitle')}</p>
        </div>
      </header>

      <div className="grid gap-5 px-5 py-4 lg:grid-cols-2">
        {/* Passphrase + options */}
        <div className="space-y-4">
          <Field label={t('export.passphrase')} required hint={!passError ? t('export.passphraseHint') : undefined} error={passError ?? undefined}>
            <SecretInput
              value={passphrase}
              onChange={setPassphrase}
              placeholder={t('export.passphrasePlaceholder')}
              autoComplete="new-password"
              invalid={!!passError}
              reveal={reveal}
              onToggle={() => setReveal((v) => !v)}
              showLabel={t('export.show')}
              hideLabel={t('export.hide')}
            />
            <div className="mt-2 flex items-center gap-2">
              <div className="flex h-1.5 flex-1 gap-1" aria-hidden>
                {[0, 1, 2, 3].map((i) => (
                  <span key={i} className={cn('h-1.5 flex-1 rounded-full', i < strength.level ? STRENGTH_BAR[strength.level - 1] : 'bg-slate-200 dark:bg-slate-600')} />
                ))}
              </div>
              <span className="text-xs text-slate-500">
                {t('export.strengthLabel')}: <span className="font-medium text-slate-700">{t(`export.strength${strength.label}`)}</span>
              </span>
            </div>
          </Field>

          <Field label={t('export.repeat')} required>
            <SecretInput
              value={repeat}
              onChange={setRepeat}
              placeholder={t('export.repeatPlaceholder')}
              autoComplete="new-password"
              invalid={!!passError}
              reveal={reveal}
              onToggle={() => setReveal((v) => !v)}
              showLabel={t('export.show')}
              hideLabel={t('export.hide')}
            />
          </Field>

          <label className="flex items-start gap-3 rounded-lg border border-slate-200 p-3">
            <input type="checkbox" className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600" checked={includePhotos} onChange={(e) => setIncludePhotos(e.target.checked)} disabled={busy} />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-slate-900">{t('export.photos')}</span>
              <span className="mt-0.5 block text-xs text-slate-500">{t('export.photosHint')}</span>
            </span>
          </label>

          <label className="flex items-start gap-3 rounded-lg border border-slate-200 p-3">
            <input type="checkbox" className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600" checked={includePasswords} onChange={(e) => setIncludePasswords(e.target.checked)} disabled={busy} />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-slate-900">{t('export.passwords')}</span>
              <span className="mt-0.5 block text-xs text-slate-500">{t('export.passwordsHint')}</span>
            </span>
          </label>
        </div>

        {/* Scope */}
        <div className="space-y-2">
          <p className="label">{t('export.scope')}</p>
          {scopes.map((s) => (
            <label key={s.mode} className={cn('flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition', scopeMode === s.mode ? 'border-brand-400 bg-brand-50/60 dark:border-brand-500/50 dark:bg-brand-500/15' : 'border-slate-200 hover:bg-slate-50')}>
              <input type="radio" name="backup-scope" className="mt-0.5 h-4 w-4 border-slate-300 text-brand-600" checked={scopeMode === s.mode} onChange={() => { setScopeMode(s.mode); setScopeError(null) }} disabled={busy} />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-slate-900">{s.label}</span>
                <span className="mt-0.5 block text-xs text-slate-500">{s.hint}</span>
              </span>
            </label>
          ))}

          {scopeMode === 'rooms' && (
            <div className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-2">
              {(rooms.data ?? []).length === 0 && <p className="px-1 py-2 text-xs text-slate-500">{t('export.noRooms')}</p>}
              {(rooms.data ?? []).map((room) => (
                <label key={room.id} className="flex items-center gap-2 rounded px-1 py-1 text-sm text-slate-800 hover:bg-slate-50">
                  <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-brand-600" checked={roomIds.includes(room.id)} onChange={() => setRoomIds((ids) => toggleId(ids, room.id))} disabled={busy} />
                  <span dir="ltr" className="font-medium">{room.code}</span>
                  {room.teamType && <span className="text-xs text-slate-400">{room.teamType}</span>}
                </label>
              ))}
            </div>
          )}

          {scopeMode === 'departments' && (
            <div className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-2">
              {(departments.data ?? []).length === 0 && <p className="px-1 py-2 text-xs text-slate-500">{t('export.noDepartments')}</p>}
              {(departments.data ?? []).map((dept) => (
                <label key={dept.id} className="flex items-center gap-2 rounded px-1 py-1 text-sm text-slate-800 hover:bg-slate-50">
                  <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-brand-600" checked={departmentIds.includes(dept.id)} onChange={() => setDepartmentIds((ids) => toggleId(ids, dept.id))} disabled={busy} />
                  <span>{dept.name}</span>
                </label>
              ))}
            </div>
          )}
          {scopeError && <p className="text-xs text-red-600 dark:text-red-400">{scopeError}</p>}
        </div>
      </div>

      <div className="space-y-3 border-t border-slate-200 px-5 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={submit} loading={busy} disabled={busy}>
            <HardDriveDownload className="h-4 w-4" /> {t('export.submit')}
          </Button>
          {busy && (
            <span className="flex items-center gap-2 text-xs text-slate-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('export.working')}
            </span>
          )}
        </div>

        <p className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-500/15 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('export.keepPassphrase')}
        </p>

        {result && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-200">
            <p className="flex items-center gap-2 font-medium">
              <CheckCircle2 className="h-3.5 w-3.5" /> {t('export.done', { name: result.filename, size: fmtBytes(result.size) })}
            </p>
            <p className="mt-1 text-emerald-800 dark:text-emerald-300">{t('export.contents')}</p>
          </div>
        )}
        {error && (
          <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/15 dark:text-red-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
          </p>
        )}
      </div>
    </section>
  )
}

function RestorePanel() {
  const { t } = useTranslation(['backup', 'common'])
  const previewMutation = useBackupPreview()
  const applyMutation = useBackupApply()
  const fileInput = useRef<HTMLInputElement>(null)

  const [file, setFile] = useState<File | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [reveal, setReveal] = useState(false)
  const [preview, setPreview] = useState<BackupPreview | null>(null)
  const [decisions, setDecisions] = useState<Record<string, BackupDecisionVerb>>({})
  const [confirming, setConfirming] = useState(false)
  const [applied, setApplied] = useState<{ result: BackupApplyResult; name: string; at: string } | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [passError, setPassError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  /** The server's reason sentences, mapped to the owner's language where they are fixed. */
  const reasonText = (row: BackupPreviewRow): string => {
    if (row.reason.startsWith('This record already exists (same id)')) return t('restore.reasonUpdate')
    if (row.reason.startsWith('Nothing with this id or natural key exists')) return t('restore.reasonCreate')
    if (row.reason.startsWith('Its natural key is already used by another record')) {
      const id = /\(id ([^)]+)\)/.exec(row.reason)?.[1] ?? '—'
      return t('restore.reasonConflictSameId', { id })
    }
    if (row.reason.startsWith('Same ')) return t('restore.reasonConflictKey', { id: /\(([^)]+)\)/.exec(row.reason)?.[1] ?? '—', key: row.naturalKey })
    return row.reason
  }

  const decisionLabel = (verb: BackupDecisionVerb) =>
    verb === 'new' ? t('restore.decisionNew') : verb === 'update' ? t('restore.decisionUpdate') : t('restore.decisionSkip')

  const describe = (err: unknown, fallback: string): string => {
    if (err instanceof ApiError) {
      if (err.code === 'WRONG_PASSPHRASE') return t('restore.wrongPassphrase')
      if (err.code === 'INVALID_BACKUP') return t('restore.invalidFile')
      if (err.hasFieldErrors) return err.fieldInfos.map((f) => fieldErrorText(f, t)).join(' · ')
      return errorText(err, t)
    }
    return err ? errorText(err, t) : fallback
  }

  const items: PreviewItem[] = useMemo(() => {
    if (!preview) return []
    return ENTITY_ORDER.flatMap((entity) => (preview.entities[entity] ?? []).map((row) => ({ entity, row })))
  }, [preview])

  const groups = useMemo(
    () => ENTITY_ORDER.map((entity) => ({ entity, rows: preview?.entities[entity] ?? [] })).filter((g) => g.rows.length > 0),
    [preview],
  )

  const verbOf = (item: PreviewItem): BackupDecisionVerb => decisions[rowKey(item.entity, item.row.id)] ?? defaultVerb(item.row.action)
  const setVerb = (entity: string, id: string, verb: BackupDecisionVerb) =>
    setDecisions((prev) => ({ ...prev, [rowKey(entity, id)]: verb }))
  const setAll = (verb: BackupDecisionVerb) =>
    setDecisions(Object.fromEntries(items.map((item) => [rowKey(item.entity, item.row.id), verb])))
  const toWrite = items.filter((item) => verbOf(item) !== 'skip').length
  const toSkip = items.length - toWrite

  const chooseFile = (picked: File | null) => {
    setFile(picked)
    setFileError(null)
    setError(null)
    setPreview(null)
    setApplied(null)
    setConfirming(false)
  }

  const runPreview = async () => {
    setError(null)
    setFileError(null)
    setPassError(null)
    if (!file) { setFileError(t('restore.errorNoFile')); return }
    if (!passphrase) { setPassError(t('restore.errorNoPassphrase')); return }
    try {
      const next = await previewMutation.mutateAsync({ file, passphrase })
      const defaults: Record<string, BackupDecisionVerb> = {}
      for (const entity of ENTITY_ORDER) {
        for (const row of next.entities[entity] ?? []) defaults[rowKey(entity, row.id)] = defaultVerb(row.action)
      }
      setPreview(next)
      setDecisions(defaults)
      setConfirming(false)
      setApplied(null)
    } catch (err) {
      // The chosen file stays in state: the owner can correct the passphrase and press Preview again.
      setPreview(null)
      setError(describe(err, t('restore.failed')))
    }
  }

  const runApply = async () => {
    if (!file) return
    setError(null)
    const payload: BackupDecisions = {}
    for (const item of items) {
      payload[item.entity] = { ...(payload[item.entity] ?? {}), [item.row.id]: verbOf(item) }
    }
    try {
      const result = await applyMutation.mutateAsync({ file, passphrase, decisions: payload })
      setApplied({ result, name: file.name, at: new Date().toISOString() })
      setPreview(null)
      setConfirming(false)
    } catch (err) {
      setConfirming(false)
      setError(describe(err, t('restore.applyFailed')))
    }
  }

  const reset = () => {
    setFile(null)
    setPassphrase('')
    setPreview(null)
    setApplied(null)
    setConfirming(false)
    setError(null)
    setFileError(null)
    setPassError(null)
    if (fileInput.current) fileInput.current.value = ''
  }

  const totals = preview?.summary.totals
  const busyPreview = previewMutation.isPending
  const busyApply = applyMutation.isPending

  return (
    <section className="card">
      <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
          <FileArchive className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-900">{t('restore.title')}</h2>
          <p className="mt-0.5 text-sm text-slate-500">{t('restore.subtitle')}</p>
        </div>
      </header>

      {applied ? (
        <div className="space-y-4 px-5 py-4">
          <div className="flex items-start gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 dark:border-emerald-500/30 dark:bg-emerald-500/15">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">{t('restore.resultTitle')}</p>
              <p className="mt-0.5 text-xs text-emerald-800 dark:text-emerald-300">
                {t('restore.resultSubtitle', { name: applied.name, date: fmtDate(applied.at, true) })}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {([
              ['resultCreated', applied.result.created, 'text-emerald-700 dark:text-emerald-300'],
              ['resultUpdated', applied.result.updated, 'text-sky-700 dark:text-sky-300'],
              ['resultSkipped', applied.result.skipped, 'text-slate-700'],
              ['resultWarnings', applied.result.warnings.length, 'text-amber-700 dark:text-amber-300'],
              ['resultErrors', applied.result.errors.length, 'text-red-700 dark:text-red-300'],
            ] as const).map(([key, value, tone]) => (
              <div key={key} className="rounded-lg border border-slate-200 px-3 py-2">
                <p className={cn('text-lg font-semibold', tone)}>{fmtNum(value)}</p>
                <p className="text-xs text-slate-500">{t(`restore.${key}`)}</p>
              </div>
            ))}
          </div>

          {applied.result.created + applied.result.updated + applied.result.skipped === 0 && applied.result.errors.length === 0 && (
            <p className="text-sm text-slate-600">{t('restore.resultNothing')}</p>
          )}

          {applied.result.warnings.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200">
              <p className="font-medium">{t('restore.warningsTitle')}</p>
              <ul className="mt-1 list-inside list-disc space-y-0.5">
                {applied.result.warnings.map((warning, i) => <li key={i}>{warning}</li>)}
              </ul>
            </div>
          )}

          {applied.result.errors.length > 0 && (
            <div>
              <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('restore.errorsTitle')}</p>
              <TableWrap>
                <thead className="bg-slate-50">
                  <tr>
                    <th className="th">{t('restore.columnRecord')}</th>
                    <th className="th">{t('restore.columnReason')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {applied.result.errors.map((row) => (
                    <tr key={`${row.entity}:${row.id}`}>
                      <td className="td">
                        <div className="text-xs text-slate-500">{isEntityKey(row.entity) ? t(`restore.types.${row.entity}`) : row.entity}</div>
                        <div dir="ltr" className="font-medium text-slate-900">{row.label ?? row.id}</div>
                      </td>
                      <td className="td text-xs text-slate-600">{row.message}</td>
                    </tr>
                  ))}
                </tbody>
              </TableWrap>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-3">
            <Button variant="secondary" onClick={reset}>
              <RefreshCw className="h-4 w-4" /> {t('restore.resultAgain')}
            </Button>
            <Link to="/dashboard" className="text-sm font-medium text-brand-700 hover:underline">{t('restore.resultBack')}</Link>
          </div>
        </div>
      ) : (
        <>
          <div className="grid gap-5 px-5 py-4 lg:grid-cols-2">
            <Field label={t('restore.file')} hint={t('restore.fileHint')} error={fileError ?? undefined}>
              <input
                ref={fileInput}
                type="file"
                accept=".hvsbackup"
                className="sr-only"
                onChange={(e) => chooseFile(e.target.files?.[0] ?? null)}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" onClick={() => fileInput.current?.click()} disabled={busyPreview || busyApply}>
                  <FileUp className="h-4 w-4" /> {file ? t('restore.changeFile') : t('restore.chooseFile')}
                </Button>
                <span className="text-xs text-slate-500">
                  {file
                    ? <><span dir="ltr" className="font-medium text-slate-800">{file.name}</span> · {fmtBytes(file.size)}</>
                    : t('restore.noFile')}
                </span>
              </div>
            </Field>

            <Field label={t('restore.passphrase')} error={passError ?? undefined}>
              <SecretInput
                value={passphrase}
                onChange={setPassphrase}
                placeholder={t('restore.passphrasePlaceholder')}
                autoComplete="current-password"
                invalid={!!passError}
                reveal={reveal}
                onToggle={() => setReveal((v) => !v)}
                showLabel={t('export.show')}
                hideLabel={t('export.hide')}
              />
            </Field>
          </div>

          <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 px-5 py-4">
            <Button onClick={runPreview} loading={busyPreview} disabled={busyPreview || busyApply}>
              <FileArchive className="h-4 w-4" /> {t('restore.preview')}
            </Button>
            {busyPreview && (
              <span className="flex items-center gap-2 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('restore.working')}
              </span>
            )}
            {error && (
              <p className="flex w-full items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/15 dark:text-red-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
              </p>
            )}
          </div>

          {preview && (
            <div className="border-t border-slate-200 px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="slate">{t('restore.manifestExportedAt', { date: fmtDate(preview.manifest.exportedAt, true) })}</Badge>
                <Badge tone={preview.manifest.includesPhotos ? 'green' : 'slate'}>
                  {preview.manifest.includesPhotos ? t('restore.manifestPhotos') : t('restore.manifestNoPhotos')}
                </Badge>
                <Badge tone={preview.manifest.includesPasswords ? 'green' : 'slate'}>
                  {preview.manifest.includesPasswords ? t('restore.manifestPasswords') : t('restore.manifestNoPasswords')}
                </Badge>
              </div>

              <p className="mt-2 text-sm text-slate-700">
                {t('restore.summary', {
                  total: totals?.total ?? 0,
                  create: totals?.create ?? 0,
                  update: totals?.update ?? 0,
                  conflict: totals?.conflict ?? 0,
                })}
              </p>
              {(totals?.conflict ?? 0) > 0 && (
                <p className="mt-1 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('restore.conflictHint')}
                </p>
              )}

              {items.length === 0 ? (
                <p className="mt-3 text-sm text-slate-600">{t('restore.empty')}</p>
              ) : (
                <>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Button variant="secondary" size="sm" onClick={() => setAll('skip')} disabled={busyApply}>{t('restore.setAllSkip')}</Button>
                    <Button variant="secondary" size="sm" onClick={() => setAll('update')} disabled={busyApply}>{t('restore.setAllUpdate')}</Button>
                    <span className="text-xs text-slate-500">{t('restore.selection', { count: toWrite, skipped: toSkip })}</span>
                  </div>

                  <div className="mt-3 space-y-4">
                    {groups.map((group) => {
                      const counts = preview.summary[group.entity]
                      return (
                        <div key={group.entity} className="overflow-hidden rounded-lg border border-slate-200">
                          <div className="flex flex-wrap items-center gap-2 bg-slate-50 px-3 py-2">
                            <FileArchive className="h-3.5 w-3.5 text-slate-400" />
                            <h3 className="text-sm font-semibold text-slate-800">{t(`restore.types.${group.entity}`)}</h3>
                            <span className="text-xs text-slate-500">
                              {t('restore.typeCounts', {
                                create: counts.create,
                                update: counts.update,
                                conflict: counts.conflict,
                              })}
                            </span>
                          </div>
                          <TableWrap>
                            <thead className="bg-white">
                              <tr>
                                <th className="th">{t('restore.columnAction')}</th>
                                <th className="th">{t('restore.columnRecord')}</th>
                                <th className="th">{t('restore.columnReason')}</th>
                                <th className="th">{t('restore.columnDecision')}</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 bg-white">
                              {group.rows.map((row) => {
                                const verb = decisions[rowKey(group.entity, row.id)] ?? defaultVerb(row.action)
                                return (
                                  <tr key={row.id}>
                                    <td className="td whitespace-nowrap">
                                      <Badge tone={ACTION_TONE[row.action]}>
                                        {row.action === 'create' ? t('restore.actionCreate') : row.action === 'update' ? t('restore.actionUpdate') : t('restore.actionConflict')}
                                      </Badge>
                                    </td>
                                    <td className="td">
                                      <div dir="ltr" className="font-medium text-slate-900">{row.label}</div>
                                      <div dir="ltr" className="text-xs text-slate-400">{row.naturalKey}</div>
                                    </td>
                                    <td className="td text-xs text-slate-600">{reasonText(row)}</td>
                                    <td className="td">
                                      <Select
                                        value={verb}
                                        onChange={(e) => setVerb(group.entity, row.id, e.target.value as BackupDecisionVerb)}
                                        aria-label={t('restore.columnDecision')}
                                        className="h-8 py-0 text-xs"
                                        disabled={busyApply}
                                      >
                                        {verbOptions(row.action).map((option) => (
                                          <option key={option} value={option}>{decisionLabel(option)}</option>
                                        ))}
                                      </Select>
                                    </td>
                                  </tr>
                                )
                              })}
                            </tbody>
                          </TableWrap>
                        </div>
                      )
                    })}
                  </div>

                  <div className="mt-4 border-t border-slate-200 pt-4">
                    {confirming ? (
                      <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-500/40 dark:bg-amber-500/15">
                        <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">{t('restore.confirmTitle', { count: toWrite })}</p>
                        <p className="mt-1 text-sm text-amber-900/90 dark:text-amber-200">{t('restore.confirmBody')}</p>
                        <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{t('restore.selection', { count: toWrite, skipped: toSkip })}</p>
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <Button onClick={runApply} loading={busyApply} disabled={busyApply}>{t('restore.confirmYes')}</Button>
                          <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busyApply}>{t('restore.confirmNo')}</Button>
                          {busyApply && (
                            <span className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-300">
                              <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('restore.applying')}
                            </span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-3">
                        <Button onClick={() => setConfirming(true)} disabled={busyApply || busyPreview || toWrite === 0}>
                          {t('restore.apply', { count: toWrite })}
                        </Button>
                        <span className="text-xs text-slate-500">{t('restore.selection', { count: toWrite, skipped: toSkip })}</span>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  )
}

export default function BackupPage() {
  const { t } = useTranslation(['backup', 'common'])
  const user = useAuthStore((s) => s.user)

  if (user?.role !== 'ADMIN') {
    return (
      <>
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <div className="card flex items-start gap-3 px-5 py-6">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            <p className="text-sm font-semibold text-slate-900">{t('adminOnlyTitle')}</p>
            <p className="mt-1 text-sm text-slate-600">{t('adminOnlyBody')}</p>
          </div>
        </div>
      </>
    )
  }

  return (
    <>
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      <div className="space-y-6">
        <ExportPanel />
        <RestorePanel />
      </div>
    </>
  )
}
