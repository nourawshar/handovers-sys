import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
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
 */

/** Same rules the server enforces, so Save is disabled before a round-trip that would only fail. */
function validate(s: LabelSettings): string[] {
  const out: string[] = []
  const { widthMm: w, heightMm: h, columns, gapMm, marginMm } = s.paper
  if (w < 20 || w > 210) out.push('Sticker width must be 20–210 mm.')
  if (h < 12 || h > 120) out.push('Sticker height must be 12–120 mm.')
  if (columns < 1 || columns > 6) out.push('Columns must be 1–6.')
  if (gapMm < 0 || gapMm > 10) out.push('Gap must be 0–10 mm.')
  if (marginMm < 0 || marginMm > 25) out.push('Margin must be 0–25 mm.')
  if (s.qr.sizeMm < 12 || s.qr.sizeMm > 40) out.push('QR size must be 12–40 mm.')
  if (s.qr.sizeMm > h - 2) out.push(`The QR (${s.qr.sizeMm} mm) is taller than the sticker allows (max ${Math.max(0, h - 2)} mm for a ${h} mm sticker).`)
  if (s.fields.customKeys.length > 40) out.push('At most 40 custom columns.')
  return out
}

/** Non-blocking: the server accepts it, but the page will spill. */
function fitWarnings(s: LabelSettings): string[] {
  const out: string[] = []
  const { widthMm: w, heightMm: h, columns, gapMm, marginMm } = s.paper
  const neededW = columns * w + (columns - 1) * gapMm
  const availableW = 210 - 2 * marginMm
  if (neededW > availableW + 0.01) out.push(`${columns} × ${w} mm + gaps needs ${neededW.toFixed(1)} mm; an A4 page has ${availableW} mm of usable width.`)
  const availableH = 297 - 2 * marginMm
  if (h > availableH) out.push(`A ${h} mm sticker is taller than the ${availableH} mm of usable page height.`)
  return out
}

/** A number input that only commits a valid, in-range value (typing "7" on the way to "70" works). */
function NumField({
  label, value, min, max, step = 1, suffix = 'mm', onChange, disabled,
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

  return (
    <label className="block">
      <span className="label">{label}</span>
      <span className="relative mt-1 block">
        <input
          type="number"
          inputMode="decimal"
          className="input pr-9"
          value={text}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit() } }}
        />
        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">{suffix}</span>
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
  const { paper, qr, fields } = settings
  const printed = [
    fields.name && 'name',
    fields.serialNumber && 'serial',
    fields.imei && 'IMEI',
    ...(fields.customKeys.length ? [`${fields.customKeys.length} custom column${fields.customKeys.length === 1 ? '' : 's'}`] : []),
  ].filter(Boolean) as string[]
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
      <div className="flex gap-2"><dt className="shrink-0 text-slate-500">Paper:</dt><dd className="text-slate-800">{paper.widthMm} × {paper.heightMm} mm · {paper.columns} per row · {paper.gapMm} mm gap · {paper.marginMm} mm margin</dd></div>
      <div className="flex gap-2"><dt className="shrink-0 text-slate-500">QR:</dt><dd className="text-slate-800">{qr.sizeMm} mm · code under it {qr.codeUnderQr ? 'yes' : 'no'}</dd></div>
      <div className="flex gap-2 sm:col-span-2"><dt className="shrink-0 text-slate-500">Prints:</dt><dd className="text-slate-800">code{printed.length ? `, ${printed.join(', ')}` : ' only'}</dd></div>
      <div className="flex gap-2 sm:col-span-2"><dt className="shrink-0 text-slate-500">A4 sheet:</dt><dd className="text-slate-800">{labelRowsPerSheet(settings)} rows × {labelColumnsPerSheet(settings)} columns = {stickersPerSheet(settings)} stickers</dd></div>
    </dl>
  )
}

function PreviewBox({ asset, settings, source, loading }: { asset: Asset | null; settings: LabelSettings; source: 'scan' | 'newest' | null; loading: boolean }) {
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium uppercase tracking-wide text-slate-500">Preview · 1:1</span>
        {source && (
          <span className="text-xs text-slate-500">
            {asset ? <span className="font-mono">{asset.code}</span> : null}
            {source === 'scan' ? ' · last scanned' : ' · newest asset'}
          </span>
        )}
      </div>
      <div className="flex min-h-[9rem] items-center justify-center overflow-auto rounded-lg border border-slate-200 bg-slate-100 p-4">
        {loading ? (
          <Spinner label="Loading preview…" />
        ) : asset ? (
          <QrLabelPreviewFrame settings={settings}>
            <QrLabel variant="asset" token={assetToken(asset.id)} code={asset.code} settings={settings} lines={assetLabelLines(asset, settings)} />
          </QrLabelPreviewFrame>
        ) : (
          <p className="max-w-[22rem] text-center text-sm text-slate-500">
            No asset to preview yet. Scan one (or add one) and its sticker shows up here.
          </p>
        )}
      </div>
    </div>
  )
}

export default function LabelDesigner() {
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
  const problems = validate(draft)
  const fits = fitWarnings(draft)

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
        setNotice({ kind: 'ok', text: 'Saved — every machine now prints this design.' })
      },
      onError: (err) => setNotice({ kind: 'err', text: (err as Error).message || 'The design could not be saved.' }),
    })
  }

  const onReset = () => {
    setDraft(LABEL_SETTINGS_DEFAULTS)
    setTouched(true)
    setNotice({ kind: 'ok', text: 'Back to the defaults — press Save to apply them everywhere.' })
  }

  const sheetCount = `${labelRowsPerSheet(draft)} rows × ${labelColumnsPerSheet(draft)} columns = ${stickersPerSheet(draft)} stickers per A4 sheet`

  /* ---------- read-only: everyone who is not an admin ---------- */
  if (!admin) {
    return (
      <section className="card p-5" aria-label="Label printing">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Tag className="h-4 w-4 text-slate-400" aria-hidden /> Label printing
          </h2>
          <Badge>Read only</Badge>
        </div>
        <p className="mb-4 text-xs text-slate-500">
          Only an admin can change the sticker design — this is the design every machine prints.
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
    <section className="card p-5" aria-label="Label printing">
      <div className="mb-1 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Tag className="h-4 w-4 text-slate-400" aria-hidden /> Label printing
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            The sticker design is shared: saving it changes what every machine prints. Assignment stickers are fixed.
          </p>
        </div>
        <span className="flex items-center gap-2">
          {dirty && <Badge tone="amber">Unsaved changes</Badge>}
          {!dirty && !notice && <Badge tone="green">Saved</Badge>}
        </span>
      </div>

      {settingsQuery.isError && (
        <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          The saved design could not be loaded — the preview shows the defaults. Saving will tell you whether it can be stored.
        </p>
      )}

      <div className="mt-4 grid gap-6 lg:grid-cols-5">
        {/* ---------- controls ---------- */}
        <div className="space-y-6 lg:col-span-3">
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Paper</h3>
            <label className="block">
              <span className="label">Sheet</span>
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
                {LABEL_PAPER_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                <option value="custom">Custom</option>
              </Select>
            </label>
            <p className="mt-1 text-xs text-slate-500">
              {presetDef ? 'A standard sheet — change a number below to make it custom.' : 'Custom size: every number is free.'}
            </p>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
              <NumField label="Width" value={draft.paper.widthMm} min={20} max={210} step={0.5} onChange={(v) => setPaper({ widthMm: v, preset: 'custom' })} />
              <NumField label="Height" value={draft.paper.heightMm} min={12} max={120} step={0.5} onChange={(v) => setPaper({ heightMm: v, preset: 'custom' })} />
              <NumField label="Per row" value={draft.paper.columns} min={1} max={6} suffix="cols" onChange={(v) => setPaper({ columns: v, preset: 'custom' })} />
              <NumField label="Gap" value={draft.paper.gapMm} min={0} max={10} step={0.5} onChange={(v) => setPaper({ gapMm: v, preset: 'custom' })} />
              <NumField label="Margin" value={draft.paper.marginMm} min={0} max={25} step={0.5} onChange={(v) => setPaper({ marginMm: v, preset: 'custom' })} />
            </div>
          </div>

          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">QR code</h3>
            <div className="grid grid-cols-2 gap-3">
              <NumField label="QR size" value={draft.qr.sizeMm} min={12} max={40} step={0.5} onChange={(v) => upd((s) => ({ ...s, qr: { ...s.qr, sizeMm: v } }))} />
            </div>
            <div className="mt-2">
              <CheckRow
                checked={draft.qr.codeUnderQr}
                onChange={(v) => upd((s) => ({ ...s, qr: { ...s.qr, codeUnderQr: v } }))}
                label="Repeat the code under the QR"
                hint="The fallback when a sticker is scratched."
              />
            </div>
          </div>

          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Fields</h3>
              <div className="flex items-center gap-1">
                <Button size="sm" variant="ghost" onClick={selectAll}><Check className="h-3.5 w-3.5" /> Select all</Button>
                <Button size="sm" variant="ghost" onClick={clearAll}>Clear</Button>
              </div>
            </div>
            <p className="mb-2 text-xs text-slate-500">The asset code is always printed. A column the asset does not have is simply skipped.</p>
            <div className="rounded-lg border border-slate-200 p-2">
              <CheckRow checked={draft.fields.name} onChange={(v) => upd((s) => ({ ...s, fields: { ...s.fields, name: v } }))} label="Name" />
              <CheckRow checked={draft.fields.serialNumber} onChange={(v) => upd((s) => ({ ...s, fields: { ...s.fields, serialNumber: v } }))} label="Serial number" />
              <CheckRow checked={draft.fields.imei} onChange={(v) => upd((s) => ({ ...s, fields: { ...s.fields, imei: v } }))} label="IMEI" hint="Only phones have one — other stickers skip it." />

              {columnOptions.length > 0 ? (
                <div className="mt-2 grid grid-cols-1 gap-x-4 border-t border-slate-100 pt-2 sm:grid-cols-2">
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
                <p className="mt-2 border-t border-slate-100 px-1 pt-2 text-xs text-slate-500">
                  {fieldsQuery.isLoading ? 'Loading the custom columns…' : 'No custom columns are defined on any category yet.'}
                </p>
              )}
            </div>
          </div>

          <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
            <span className="inline-flex items-center gap-1.5"><Info className="h-4 w-4 text-slate-400" aria-hidden /> A4 sheet: <b className="font-semibold">{sheetCount}</b></span>
          </div>

          {problems.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800" role="alert">
              {problems.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}
          {problems.length === 0 && fits.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              {fits.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}

          {notice && (
            <p
              role="status"
              className={cn('rounded-lg border px-3 py-2 text-sm',
                notice.kind === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-red-200 bg-red-50 text-red-800')}
            >
              {notice.text}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={onSave} loading={save.isPending} disabled={!dirty || problems.length > 0}>
              <Save className="h-4 w-4" /> Save
            </Button>
            <Button variant="secondary" onClick={onReset} disabled={save.isPending}>
              <RotateCcw className="h-4 w-4" /> Reset to defaults
            </Button>
            {asset && (
              <Link to={`/assets/labels?ids=${asset.id}`} className="ml-auto">
                <Button variant="ghost"><Printer className="h-4 w-4" /> Print a test sheet</Button>
              </Link>
            )}
          </div>
        </div>

        {/* ---------- preview ---------- */}
        <div className="lg:col-span-2">
          <PreviewBox asset={asset} settings={draft} source={source} loading={previewLoading} />
          <p className="mt-2 text-xs text-slate-500">
            The preview is a real sticker at 1:1 mm. “Print a test sheet” opens the labels page with this asset.
          </p>
        </div>
      </div>
    </section>
  )
}
