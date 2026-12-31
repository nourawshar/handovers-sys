import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useQueryClient } from '@tanstack/react-query'
import { Check, Info, Printer, RotateCcw, Save, Tag } from 'lucide-react'
import {
  LABEL_PAPER_PRESETS, LABEL_SETTINGS_DEFAULTS, useAsset, useAssets, useLabelFields, useLabelSettingsQuery, useSaveLabelSettings,
} from '@/api/hooks'
import type { ScanHit } from '@/api/hooks'
import type { Asset, LabelFieldOption, LabelPaper, LabelSettings } from '@/api/types'
import QrLabel, { QrLabelPreviewFrame, assetLabelLines, labelColumnsPerSheet, labelRowsPerSheet, stickersPerSheet } from '@/components/QrLabel'
import { assetToken } from '@/lib/qr'
import { Badge, Button, Select, Spinner } from '@/components/ui'
import { useAuthStore } from '@/store/auth'
import { isAdmin } from '@/lib/permissions'
import { cn } from '@/lib/utils'

/**
 * Phase 12 FE-L — the label designer on `/scan`.
 *
 * One shared design lives in the database (`GET/PUT /settings/label`), so changing the paper here
 * changes what every machine prints. The panel is ADMIN-only to save; everyone else sees the saved
 * design read-only with a preview, because a team leader still needs to know what a sticker looks
 * like before handing one out.
 *
 * The preview is a real `<QrLabel>` at 1:1 mm built from the same object the sheet uses, so there is
 * nothing to keep in sync: the sticker you see is the sticker `/assets/labels` prints. It previews
 * the most recently scanned asset (read off the query cache — the scanner lives in `ScanPanel`, which
 * this panel must not touch) and falls back to the newest asset in your scope.
 *
 * Phase 13: the panel is chrome and translates (and mirrors in Arabic); the sticker inside the
 * preview is print geometry and is pinned to LTR by `QrLabelPreviewFrame`.
 */

/** Preset ids are data; the three labels the clinic reads are not. */
const PRESET_KEYS: Record<string, string> = {
  '50x25': 'designer.preset50x25',
  '70x40': 'designer.preset70x40',
  '38x21.5': 'designer.preset38x215',
  '50x30': 'designer.preset50x30',
}

/** Same rules the server enforces, so Save is disabled before a round-trip that would only fail. */
function validate(s: LabelSettings, t: TFunction): string[] {
  const out: string[] = []
  const { widthMm: w, heightMm: h, columns, gapMm, marginMm } = s.paper
  if (w < 20 || w > 210) out.push(t('designer.warnWidth'))
  if (h < 12 || h > 120) out.push(t('designer.warnHeight'))
  if (columns < 1 || columns > 6) out.push(t('designer.warnColumns'))
  if (gapMm < 0 || gapMm > 10) out.push(t('designer.warnGap'))
  if (marginMm < 0 || marginMm > 25) out.push(t('designer.warnMargin'))
  if (s.qr.sizeMm < 12 || s.qr.sizeMm > 40) out.push(t('designer.warnQrSize'))
  if (s.qr.sizeMm > h - 2) out.push(t('designer.warnQrTooTall', { qr: s.qr.sizeMm, max: Math.max(0, h - 2), height: h }))
  if (s.fields.customKeys.length > 40) out.push(t('designer.warnTooManyKeys'))
  return out
}

/** Non-blocking: the server accepts it, but the page will spill. */
function fitWarnings(s: LabelSettings, t: TFunction): string[] {
  const out: string[] = []
  const { widthMm: w, heightMm: h, columns, gapMm, marginMm } = s.paper
  const neededW = columns * w + (columns - 1) * gapMm
  const availableW = 210 - 2 * marginMm
  if (neededW > availableW + 0.01) out.push(t('designer.warnFitsWidth', { columns, width: w, needed: neededW.toFixed(1), available: availableW }))
  const availableH = 297 - 2 * marginMm
  if (h > availableH) out.push(t('designer.warnFitsHeight', { height: h, available: availableH }))
  return out
}

/** A number input that only commits a valid, in-range value (typing "7" on the way to "70" works). */
function NumField({
  label, value, min, max, step = 1, suffix, onChange, disabled,
}: {
  label: string; value: number; min: number; max: number; step?: number; suffix?: string
  onChange: (v: number) => void; disabled?: boolean
}) {
  const [text, setText] = useState(String(value))
  // Follow the parent (preset click, reset) but never fight the user mid-keystroke.
  useEffect(() => { setText(String(value)) }, [value])

  const commit = () => {
    const n = Number(text.replace(',', '.'))
    if (!Number.isFinite(n)) { setText(String(value)); return }
    const clamped = Math.min(max, Math.max(min, Math.round(n * 100) / 100))
    setText(String(clamped))
    if (clamped !== value) onChange(clamped)
  }

  /**
   * Typing commits as soon as the number is valid and already in range ("26" for QR size lands on
   * the keypress), so a Save click can never report success against a value the input no longer
   * shows. A partial entry ("7" on the way to "70") falls outside the range and waits for blur/Enter.
   */
  const onText = (raw: string) => {
    setText(raw)
    const n = Number(raw.replace(',', '.'))
    if (!raw.trim() || !Number.isFinite(n) || n < min || n > max) return
    if (n !== value) onChange(n)
  }

  return (
    <label className="block">
      <span className="label">{label}</span>
      <span className="relative mt-1 block">
        <input
          type="number"
          inputMode="decimal"
          className="input pe-9"
          value={text}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          onChange={(e) => onText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit() } }}
        />
        <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">{suffix}</span>
      </span>
    </label>
  )
}

function CheckRow({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return (
    <label className={cn('flex items-start gap-2.5 rounded-lg px-1 py-1.5 text-sm', disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-slate-50')}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
      />
      <span className="min-w-0">
        <span className="block text-slate-800">{label}</span>
        {hint && <span className="block text-xs text-slate-500">{hint}</span>}
      </span>
    </label>
  )
}

/**
 * The most recently scanned ASSET, read from react-query's mutation cache (that is where
 * `useScanResolve` puts its answer). No scanner change is needed — and none is made.
 */
function useLastScannedAssetId(): string | null {
  const qc = useQueryClient()
  const [id, setId] = useState<string | null>(null)

  useEffect(() => {
    const cache = qc.getMutationCache()
    const pick = () => {
      const hits = cache
        .getAll()
        .map((m) => m.state.data as Partial<ScanHit> | undefined)
        .filter((d): d is ScanHit => !!d && d.type === 'ASSET' && typeof d.id === 'string' && !!d.code)
      const last = hits[hits.length - 1]
      if (last) setId((prev) => (prev === last.id ? prev : last.id))
    }
    pick()
    // Every state change of a mutation (including the success of a new scan) runs `pick` again.
    return cache.subscribe(() => pick())
  }, [qc])

  return id
}

/** The asset the preview draws: the last scanned one, else the newest asset the user may see. */
function usePreviewAsset(): { asset: Asset | null; loading: boolean; source: 'scan' | 'newest' | null } {
  const scannedId = useLastScannedAssetId()
  const newest = useAssets({ sort: 'createdAt', order: 'desc', pageSize: 1 })
  const newestId = newest.data?.items?.[0]?.id ?? null
  const targetId = scannedId ?? newestId
  const detail = useAsset(targetId ?? undefined)
  const asset = detail.data?.asset ?? null
  return {
    asset: asset && asset.id === targetId ? asset : null,
    loading: !asset && (detail.isLoading || newest.isLoading),
    source: scannedId ? 'scan' : newestId ? 'newest' : null,
  }
}

function SettingsSummary({ settings }: { settings: LabelSettings }) {
  const { t } = useTranslation(['assets', 'common'])
  const { paper, qr, fields } = settings
  const printed = [
    fields.name && t('common:name'),
    fields.serialNumber && t('designer.fieldSerial'),
    fields.imei && t('designer.fieldImei'),
    ...(fields.customKeys.length ? [t('designer.customColumns', { count: fields.customKeys.length })] : []),
  ].filter(Boolean) as string[]
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
      <div className="flex gap-2">
        <dt className="shrink-0 text-slate-500">{t('designer.summaryPaper')}</dt>
        <dd className="text-slate-800">
          {t('designer.paperMm', { width: paper.widthMm, height: paper.heightMm })} · {t('designer.paperPerRow', { count: paper.columns })} · {t('designer.paperGap', { value: paper.gapMm })} · {t('designer.paperMargin', { value: paper.marginMm })}
        </dd>
      </div>
      <div className="flex gap-2">
        <dt className="shrink-0 text-slate-500">{t('designer.summaryQr')}</dt>
        <dd className="text-slate-800">{t('designer.qrSummary', { size: qr.sizeMm, answer: qr.codeUnderQr ? t('common:yes') : t('common:no') })}</dd>
      </div>
      <div className="flex gap-2 sm:col-span-2">
        <dt className="shrink-0 text-slate-500">{t('designer.summaryPrints')}</dt>
        <dd className="text-slate-800">{printed.length ? t('designer.printsWith', { fields: printed.join(', ') }) : t('designer.printsOnly')}</dd>
      </div>
      <div className="flex gap-2 sm:col-span-2">
        <dt className="shrink-0 text-slate-500">{t('designer.summaryA4')}</dt>
        <dd className="text-slate-800">{t('designer.sheetCount', { rows: labelRowsPerSheet(settings), columns: labelColumnsPerSheet(settings), total: stickersPerSheet(settings) })}</dd>
      </div>
    </dl>
  )
}

function PreviewBox({ asset, settings, source, loading }: { asset: Asset | null; settings: LabelSettings; source: 'scan' | 'newest' | null; loading: boolean }) {
  const { t } = useTranslation('assets')
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium uppercase tracking-wide text-slate-500">{t('designer.previewLabel')}</span>
        {source && (
          <span className="text-xs text-slate-500">
            {asset ? <span className="font-mono" dir="ltr">{asset.code}</span> : null}
            {source === 'scan' ? ` · ${t('designer.lastScanned')}` : ` · ${t('designer.newestAsset')}`}
          </span>
        )}
      </div>
      <div className="flex min-h-[9rem] items-center justify-center overflow-auto rounded-lg border border-slate-200 bg-slate-100 p-4">
        {loading ? (
          <Spinner label={t('designer.loadingPreview')} />
        ) : asset ? (
          <QrLabelPreviewFrame settings={settings}>
            <QrLabel variant="asset" token={assetToken(asset.id)} code={asset.code} settings={settings} lines={assetLabelLines(asset, settings)} />
          </QrLabelPreviewFrame>
        ) : (
          <p className="max-w-[22rem] text-center text-sm text-slate-500">
            {t('designer.noPreview')}
          </p>
        )}
      </div>
    </div>
  )
}

export default function LabelDesigner() {
  const { t } = useTranslation(['assets', 'common'])
  const user = useAuthStore((s) => s.user)
  const admin = isAdmin(user)

  const settingsQuery = useLabelSettingsQuery()
  const saved = settingsQuery.data ?? LABEL_SETTINGS_DEFAULTS
  const save = useSaveLabelSettings()
  const fieldsQuery = useLabelFields()
  const customFields: LabelFieldOption[] = fieldsQuery.data ?? []
  const { asset, loading: previewLoading, source } = usePreviewAsset()

  const [draft, setDraft] = useState<LabelSettings>(saved)
  /** Once the admin types, a late-arriving server value must not overwrite the draft. */
  const [touched, setTouched] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  useEffect(() => {
    if (!touched) setDraft(saved)
  }, [saved, touched])

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved])
  const problems = validate(draft, t)
  const fits = fitWarnings(draft, t)

  const upd = (fn: (s: LabelSettings) => LabelSettings) => {
    setTouched(true)
    setNotice(null)
    setDraft((prev) => fn(prev))
  }
  const setPaper = (p: Partial<LabelPaper>) => upd((s) => ({ ...s, paper: { ...s.paper, ...p } }))
  const presetDef = LABEL_PAPER_PRESETS.find((p) => p.id === draft.paper.preset)

  const toggleKey = (key: string, on: boolean) =>
    upd((s) => ({
      ...s,
      fields: {
        ...s.fields,
        customKeys: on ? [...s.fields.customKeys.filter((k) => k !== key), key] : s.fields.customKeys.filter((k) => k !== key),
      },
    }))

  const allKeys = useMemo(() => customFields.map((f) => f.key), [customFields])
  const selectAll = () => upd((s) => ({ ...s, fields: { name: true, serialNumber: true, imei: true, customKeys: allKeys } }))
  const clearAll = () => upd((s) => ({ ...s, fields: { name: false, serialNumber: false, imei: false, customKeys: [] } }))

  // One row per custom column, not one per (column, category): CPU is defined on Computers AND
  // Laptops but it is the same column, so two checkboxes would be confusing. The categories are
  // shown as a hint instead.
  const columnOptions = useMemo(() => {
    const map = new Map<string, LabelFieldOption>()
    for (const f of customFields) if (!map.has(f.key)) map.set(f.key, f)
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label))
  }, [customFields])

  const onSave = () => {
    setNotice(null)
    save.mutate(draft, {
      onSuccess: (next) => {
        setTouched(false)
        setDraft(next)
        setNotice({ kind: 'ok', text: t('designer.savedNotice') })
      },
      onError: (err) => setNotice({ kind: 'err', text: (err as Error).message || t('designer.saveFailed') }),
    })
  }

  const onReset = () => {
    setDraft(LABEL_SETTINGS_DEFAULTS)
    setTouched(true)
    setNotice({ kind: 'ok', text: t('designer.resetNotice') })
  }

  /* ---------- read-only: everyone who is not an admin ---------- */
  if (!admin) {
    return (
      <section className="card p-5" aria-label={t('designer.aria')}>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Tag className="h-4 w-4 text-slate-400" aria-hidden /> {t('designer.title')}
          </h2>
          <Badge>{t('designer.readOnly')}</Badge>
        </div>
        <p className="mb-4 text-xs text-slate-500">
          {t('designer.readOnlyNote')}
        </p>
        <div className="grid gap-5 lg:grid-cols-5">
          <div className="lg:col-span-3"><SettingsSummary settings={saved} /></div>
          <div className="lg:col-span-2"><PreviewBox asset={asset} settings={saved} source={source} loading={previewLoading} /></div>
        </div>
      </section>
    )
  }

  /* ---------- the designer ---------- */
  return (
    <section className="card p-5" aria-label={t('designer.aria')}>
      <div className="mb-1 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Tag className="h-4 w-4 text-slate-400" aria-hidden /> {t('designer.title')}
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            {t('designer.sharedNote')}
          </p>
        </div>
        <span className="flex items-center gap-2">
          {dirty && <Badge tone="amber">{t('designer.unsaved')}</Badge>}
          {!dirty && !notice && <Badge tone="green">{t('designer.saved')}</Badge>}
        </span>
      </div>

      {settingsQuery.isError && (
        <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200">
          {t('designer.loadFailed')}
        </p>
      )}

      <div className="mt-4 grid gap-6 lg:grid-cols-5">
        {/* ---------- controls ---------- */}
        <div className="space-y-6 lg:col-span-3">
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('designer.sectionPaper')}</h3>
            <label className="block">
              <span className="label">{t('designer.sheet')}</span>
              <Select
                className="mt-1"
                value={draft.paper.preset}
                onChange={(e) => {
                  const id = e.target.value as LabelSettings['paper']['preset']
                  const preset = LABEL_PAPER_PRESETS.find((p) => p.id === id)
                  // Picking a preset fills every number; typing a number switches back to custom.
                  if (!preset) { setPaper({ preset: 'custom' }); return }
                  // A 22 mm QR cannot fit a 21.5 mm sticker: keep the design saveable by shrinking the
                  // QR to the largest size the new height allows (an admin can raise it again).
                  const maxQr = Math.max(12, Math.round((preset.paper.heightMm - 2) * 10) / 10)
                  upd((s) => ({
                    ...s,
                    paper: { ...preset.paper, preset: preset.id },
                    qr: { ...s.qr, sizeMm: s.qr.sizeMm > maxQr && preset.paper.heightMm - 2 >= 12 ? maxQr : s.qr.sizeMm },
                  }))
                }}
              >
                {LABEL_PAPER_PRESETS.map((p) => <option key={p.id} value={p.id}>{t(PRESET_KEYS[p.id] ?? 'designer.presetCustom', { defaultValue: p.label })}</option>)}
                <option value="custom">{t('designer.presetCustom')}</option>
              </Select>
            </label>
            <p className="mt-1 text-xs text-slate-500">
              {presetDef ? t('designer.presetHint') : t('designer.customHint')}
            </p>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
              <NumField label={t('designer.width')} value={draft.paper.widthMm} min={20} max={210} step={0.5} suffix={t('designer.mmSuffix')} onChange={(v) => setPaper({ widthMm: v, preset: 'custom' })} />
              <NumField label={t('designer.height')} value={draft.paper.heightMm} min={12} max={120} step={0.5} suffix={t('designer.mmSuffix')} onChange={(v) => setPaper({ heightMm: v, preset: 'custom' })} />
              <NumField label={t('designer.perRow')} value={draft.paper.columns} min={1} max={6} suffix={t('designer.colsSuffix')} onChange={(v) => setPaper({ columns: v, preset: 'custom' })} />
              <NumField label={t('designer.gap')} value={draft.paper.gapMm} min={0} max={10} step={0.5} suffix={t('designer.mmSuffix')} onChange={(v) => setPaper({ gapMm: v, preset: 'custom' })} />
              <NumField label={t('designer.margin')} value={draft.paper.marginMm} min={0} max={25} step={0.5} suffix={t('designer.mmSuffix')} onChange={(v) => setPaper({ marginMm: v, preset: 'custom' })} />
            </div>
          </div>

          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('designer.sectionQr')}</h3>
            <div className="grid grid-cols-2 gap-3">
              <NumField label={t('designer.qrSize')} value={draft.qr.sizeMm} min={12} max={40} step={0.5} suffix={t('designer.mmSuffix')} onChange={(v) => upd((s) => ({ ...s, qr: { ...s.qr, sizeMm: v } }))} />
            </div>
            <div className="mt-2">
              <CheckRow
                checked={draft.qr.codeUnderQr}
                onChange={(v) => upd((s) => ({ ...s, qr: { ...s.qr, codeUnderQr: v } }))}
                label={t('designer.codeUnderQr')}
                hint={t('designer.codeUnderQrHint')}
              />
            </div>
          </div>

          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{t('designer.sectionFields')}</h3>
              <div className="flex items-center gap-1">
                <Button size="sm" variant="ghost" onClick={selectAll}><Check className="h-3.5 w-3.5" /> {t('designer.selectAll')}</Button>
                <Button size="sm" variant="ghost" onClick={clearAll}>{t('common:clear')}</Button>
              </div>
            </div>
            <p className="mb-2 text-xs text-slate-500">{t('designer.fieldsHint')}</p>
            <div className="rounded-lg border border-slate-200 p-2">
              <CheckRow checked={draft.fields.name} onChange={(v) => upd((s) => ({ ...s, fields: { ...s.fields, name: v } }))} label={t('common:name')} />
              <CheckRow checked={draft.fields.serialNumber} onChange={(v) => upd((s) => ({ ...s, fields: { ...s.fields, serialNumber: v } }))} label={t('designer.fieldSerial')} />
              <CheckRow checked={draft.fields.imei} onChange={(v) => upd((s) => ({ ...s, fields: { ...s.fields, imei: v } }))} label={t('designer.fieldImei')} hint={t('designer.imeiHint')} />

              {columnOptions.length > 0 ? (
                <div className="mt-2 grid grid-cols-1 gap-x-4 border-t border-slate-100 pt-2 sm:grid-cols-2 dark:border-slate-700">
                  {columnOptions.map((f) => (
                    <CheckRow
                      key={f.key}
                      checked={draft.fields.customKeys.includes(f.key)}
                      onChange={(v) => toggleKey(f.key, v)}
                      label={f.label}
                      hint={f.categories.length ? f.categories.join(', ') : undefined}
                    />
                  ))}
                </div>
              ) : (
                <p className="mt-2 border-t border-slate-100 px-1 pt-2 text-xs text-slate-500 dark:border-slate-700">
                  {fieldsQuery.isLoading ? t('designer.loadingColumns') : t('designer.noColumns')}
                </p>
              )}
            </div>
          </div>

          <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
            <span className="inline-flex items-center gap-1.5">
              <Info className="h-4 w-4 text-slate-400" aria-hidden /> {t('designer.a4Sheet')}{' '}
              <b className="font-semibold">
                {t('designer.sheetCountLong', { rows: labelRowsPerSheet(draft), columns: labelColumnsPerSheet(draft), total: stickersPerSheet(draft) })}
              </b>
            </span>
          </div>

          {problems.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300" role="alert">
              {problems.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}
          {problems.length === 0 && fits.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200">
              {fits.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}

          {notice && (
            <p
              role="status"
              className={cn('rounded-lg border px-3 py-2 text-sm',
                notice.kind === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-200' : 'border-red-200 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300')}
            >
              {notice.text}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={onSave} loading={save.isPending} disabled={!dirty || problems.length > 0}>
              <Save className="h-4 w-4" /> {t('common:save')}
            </Button>
            <Button variant="secondary" onClick={onReset} disabled={save.isPending}>
              <RotateCcw className="h-4 w-4" /> {t('designer.resetDefaults')}
            </Button>
            {asset && (
              <Link to={`/assets/labels?ids=${asset.id}`} className="ms-auto">
                <Button variant="ghost"><Printer className="h-4 w-4" /> {t('designer.printTest')}</Button>
              </Link>
            )}
          </div>
        </div>

        {/* ---------- preview ---------- */}
        <div className="lg:col-span-2">
          <PreviewBox asset={asset} settings={draft} source={source} loading={previewLoading} />
          <p className="mt-2 text-xs text-slate-500">
            {t('designer.previewNote')}
          </p>
        </div>
      </div>
    </section>
  )
}
