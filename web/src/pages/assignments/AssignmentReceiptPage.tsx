import { Link, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Printer } from 'lucide-react'
import { useAssignmentDetail } from '@/api/hooks'
import { ErrorState, Spinner } from '@/components/ui'
import { printDate } from '@/components/AssignmentLabels'
import { titleCase } from '@/lib/utils'
import { fmtCustomValue, hasWhatsApp, orderedItems } from '@/components/AssignmentItems'
import type { AssignmentDetail, AssignmentItem, PhoneAssignmentDetail, Photo } from '@/api/types'

// Screen-only toolbar; hidden by the print CSS below. Buttons are UI and do translate.
function Toolbar({ assignmentId }: { assignmentId: string }) {
  const { t } = useTranslation(['assignments', 'common'])
  return (
    <div className="receipt-toolbar mx-auto mb-6 flex max-w-3xl flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm print:hidden">
      <Link
        to={`/assignments/${assignmentId}`}
        className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
      >
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('backToAssignment')}
      </Link>
      <button
        type="button"
        onClick={() => window.print()}
        className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-brand-700"
      >
        <Printer className="h-4 w-4" /> {t('receipt.printPdf')}
      </button>
    </div>
  )
}

function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  if (value === null || value === undefined || value === '') return null
  return (
    <div className="receipt-row">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  )
}

function humanLabel(v?: { id: string; code?: string; name?: string } | null, rawId?: string | null, fallback?: string): string | null {
  if (v) return v.code && v.name ? `${v.code} · ${v.name}` : (v.name || v.code || v.id)
  if (rawId) return fallback ? `${fallback} (${rawId.slice(0, 8)})` : rawId
  return null
}

function backupCondition(pd: PhoneAssignmentDetail, which: 1 | 2): string {
  const used = which === 1 ? pd.wa1BackupUsedGB : pd.wa2BackupUsedGB
  const total = which === 1 ? pd.wa1BackupTotalGB : pd.wa2BackupTotalGB
  if (used === null && total === null) return 'backup not recorded'
  return `${used ?? '—'} GB of ${total ?? '—'} GB`
}

function WhatsAppBlock({ pd, which }: { pd: PhoneAssignmentDetail; which: 1 | 2 }) {
  const appVariant = which === 1 ? pd.wa1AppVariant : pd.wa2AppVariant
  const phone = which === 1 ? pd.wa1PhoneNumber : pd.wa2PhoneNumber
  const backupEmail = which === 1 ? pd.wa1BackupEmail : pd.wa2BackupEmail
  const normal = which === 1 ? pd.wa1ChatNormalCount : pd.wa2ChatNormalCount
  const archived = which === 1 ? pd.wa1ChatArchivedCount : pd.wa2ChatArchivedCount

  return (
    <section className="receipt-section">
      <h2>WhatsApp {which}</h2>
      <dl className="receipt-grid">
        <DetailRow label="App variant" value={appVariant ? titleCase(appVariant) : null} />
        <DetailRow label="Phone number" value={phone ? <span className="font-mono">{phone}</span> : null} />
        <DetailRow label="Backup Gmail" value={backupEmail ? <span className="font-mono">{backupEmail}</span> : null} />
        {(pd[`wa${which}BackupDate` as 'wa1BackupDate'] || pd[`wa${which}BackupUsedGB` as 'wa1BackupUsedGB'] != null || pd[`wa${which}BackupTotalGB` as 'wa1BackupTotalGB'] != null) && (
          <DetailRow label="Backup condition" value={backupCondition(pd, which)} />
        )}
        {(normal != null || archived != null) && (
          <DetailRow
            label="Chats"
            value={`normal ${normal ?? 0} · archived ${archived ?? 0}`}
          />
        )}
      </dl>
    </section>
  )
}

const photoLabel = (t: string) => (t === 'FRONT' ? 'Ön / Front' : t === 'BACK' ? 'Arka / Back' : t === 'CONDITION' ? 'Durum / Condition' : titleCase(t))

function PhotoStrip({ photos, alt }: { photos: Photo[]; alt: string }) {
  return (
    <div className="receipt-photos">
      {photos.map((p) => (
        <div key={p.id} className="receipt-photo">
          <img src={p.url} alt={`${alt} ${p.type} photo`} />
          <span>{photoLabel(p.type)}</span>
        </div>
      ))}
    </div>
  )
}

/** One block per item: identity, condition, notes, room, custom columns, phone hardware, and ITS OWN handover photos. */
function ItemReceiptBlock({ it, photos }: { it: AssignmentItem; photos: Photo[] }) {
  const as = it.asset
  if (!as) return null
  const ph = as.phone
  const custom = (as.customFields ?? []).map((f) => ({ ...f, text: fmtCustomValue(f.value) })).filter((f) => f.text !== null)
  const roleLabel = it.role === 'PRIMARY' ? 'Ana cihaz / Main device' : it.role === 'BUNDLED' ? 'Aksesuar / Accessory' : titleCase(it.role)
  return (
    <section className="receipt-section receipt-item">
      <h2>{roleLabel} · <span className="font-mono">{as.code}</span> · {as.name}</h2>
      <dl className="receipt-grid">
        <DetailRow label="Kod / Code" value={<span className="font-mono">{as.code}</span>} />
        <DetailRow label="Ad / Name" value={as.name} />
        <DetailRow label="Kategori / Category" value={as.category?.name} />
        <DetailRow label="Seri no / Serial number" value={as.serialNumber ? <span className="font-mono">{as.serialNumber}</span> : null} />
        {(as.qty ?? 1) > 1 && <DetailRow label="Adet / Quantity" value={as.qty} />}
        <DetailRow label="Teslim durumu / Condition at handover" value={it.conditionAtHandover ? titleCase(it.conditionAtHandover) : null} />
        <DetailRow label="Oda / Room" value={as.room?.code} />
        <DetailRow label="IMEI" value={ph?.imei ? <span className="font-mono">{ph.imei}</span> : null} />
        <DetailRow label="Marka / Make" value={ph?.make} />
        <DetailRow label="Model" value={ph?.model} />
        <DetailRow label="Renk / Colour" value={ph?.color} />
        <DetailRow label="Depolama / Storage" value={ph?.storage} />
        {custom.map((f) => <DetailRow key={f.key} label={f.label} value={f.text} />)}
        <DetailRow label="Cihaz notları / Asset notes" value={as.notes} />
      </dl>
      {photos.length > 0 && (
        <>
          <h3 className="receipt-subhead">Teslim fotoğrafları / Handover photos</h3>
          <PhotoStrip photos={photos} alt={as.code} />
        </>
      )}
    </section>
  )
}

/** The printed sheet. It is a physical bilingual (TR/EN) document: never translated, never mirrored. */
function ReceiptBody({ a }: { a: AssignmentDetail }) {
  const pd = a.phoneDetail
  const sim2 = pd?.sim2Number
  const items = orderedItems(a)
  // R5: ONLY this assignment's own HANDOVER photos. Never items[].asset.photos (gallery), never RETURN.
  const handover = a.photos.filter((p) => p.context === 'HANDOVER')
  const itemAssetIds = new Set(items.map((i) => i.asset?.id).filter(Boolean))
  const wholePhotos = handover.filter((p) => !p.assetId || !itemAssetIds.has(p.assetId))

  const bitrixLabel = pd
    ? pd.bitrixAccount
      ? (pd.bitrixAccount.email || pd.bitrixAccount.identifier || pd.bitrixAccountId)
      : humanLabel(undefined, pd.bitrixAccountId, 'Bitrix')
    : null
  const cableLabel = pd ? humanLabel(pd.chargerCableAsset, pd.chargerCableAssetId, 'Charger cable') : null
  const adapterLabel = pd ? humanLabel(pd.chargerAdapterAsset, pd.chargerAdapterAssetId, 'Charger adapter') : null

  return (
    <div className="receipt-sheet" dir="ltr">
      <header className="receipt-header">
        <div className="receipt-clinic">TESLİM BELGESİ / HANDOVER RECEIPT</div>
        <h1 className="receipt-title">Device Handover</h1>
        <dl className="receipt-meta">
          <div><dt>Belge / Code</dt><dd className="font-mono">{a.assignmentCode}</dd></div>
          <div><dt>Veriliş / Assigned</dt><dd>{printDate(a.assignedAt, true)}</dd></div>
          <div><dt>Durum / Status</dt><dd>{titleCase(a.status)}</dd></div>
        </dl>
      </header>

      <section className="receipt-section">
        <h2>Teslim Edilen / Issued To</h2>
        <dl className="receipt-grid">
          <DetailRow label="Personel / Employee" value={a.employee?.fullName} />
          <DetailRow label="Departman / Department" value={a.employee?.department?.name} />
          <DetailRow label="Oda / Room" value={a.employee?.room?.code} />
          <DetailRow label="Görev / Work identity" value={a.workIdentity?.name} />
        </dl>
      </section>

      {items.map((it) => (
        <ItemReceiptBlock
          key={it.id}
          it={it}
          photos={handover.filter((p) => !!it.asset && p.assetId === it.asset.id)}
        />
      ))}

      {pd && (
        <>
          {pd.sim1Number && <section className="receipt-section">
            <h2>SIM Kartları / SIM Cards</h2>
            <dl className="receipt-grid">
              <DetailRow label="SIM 1" value={pd.sim1Number ? <span className="font-mono">{pd.sim1Number}</span> : null} />
              {sim2 && <DetailRow label="SIM 2" value={<span className="font-mono">{sim2}</span>} />}
            </dl>
          </section>}

          {hasWhatsApp(pd, 1) && <WhatsAppBlock pd={pd} which={1} />}
          {sim2 && hasWhatsApp(pd, 2) && <WhatsAppBlock pd={pd} which={2} />}

          {(bitrixLabel || cableLabel || adapterLabel) && <section className="receipt-section">
            <h2>Bağlantılar / Accounts & Accessories</h2>
            <dl className="receipt-grid">
              <DetailRow label="Bitrix hesap / Bitrix" value={bitrixLabel} />
              <DetailRow label="Şarj kablosu / Charger cable" value={cableLabel} />
              <DetailRow label="Adaptör / Adapter" value={adapterLabel} />
            </dl>
          </section>}
        </>
      )}

      {wholePhotos.length > 0 && (
        <section className="receipt-section receipt-photos-section">
          <h2>Tüm teslimat / Whole handover</h2>
          <PhotoStrip photos={wholePhotos} alt="Whole handover" />
        </section>
      )}

      {a.notes && (
        <section className="receipt-section">
          <h2>Notlar / Notes</h2>
          <p className="receipt-notes">{a.notes}</p>
        </section>
      )}

      <section className="receipt-signatures">
        <div>
          <div className="receipt-sign-line" />
          <div className="receipt-sign-label">Teslim Eden / Issued by</div>
          <div className="receipt-sign-note">Ad Soyad / Name · Tarih / Date</div>
        </div>
        <div>
          <div className="receipt-sign-line" />
          <div className="receipt-sign-label">Teslim Alan / Received by</div>
          <div className="receipt-sign-note">Ad Soyad / Name · Tarih / Date</div>
        </div>
        <div>
          <div className="receipt-sign-line" />
          <div className="receipt-sign-label">Genel Müdür / General Manager</div>
          <div className="receipt-sign-note">İmza &amp; Kaşe / Signature &amp; Stamp</div>
        </div>
      </section>
    </div>
  )
}

export default function AssignmentReceiptPage() {
  const { t } = useTranslation(['assignments', 'common'])
  const { id } = useParams()
  const { data, isLoading, isError, error, refetch } = useAssignmentDetail(id)

  if (isLoading) return <div className="grid place-items-center pt-24"><Spinner label={t('common:loading')} /></div>
  if (isError || !data) return <div className="mx-auto max-w-3xl pt-12"><ErrorState error={error} onRetry={() => refetch()} /></div>

  return (
    <div className="receipt-root min-h-screen bg-slate-100 px-4 py-8 print:m-0 print:bg-white print:p-0">
      <Toolbar assignmentId={data.id} />
      <ReceiptBody a={data} />

      <style>{`
        .receipt-root, .receipt-sheet, .receipt-row dd, .receipt-photo span, .receipt-sign-label, .receipt-sign-note, .receipt-clinic, .receipt-title { font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }

        .receipt-sheet {
          margin: 0 auto;
          max-width: 720px;
          background: #fff;
          color: #000;
          padding: 28px 32px;
          border-radius: 8px;
          box-shadow: 0 1px 3px rgb(0 0 0 / 0.12);
        }

        .receipt-header { border-bottom: 3px double #1e293b; padding-bottom: 14px; margin-bottom: 18px; }
        .receipt-clinic { font-size: 13px; letter-spacing: 0.08em; color: #334155; font-weight: 600; text-align: center; }
        .receipt-title { font-size: 22px; margin: 4px 0 12px; text-align: center; letter-spacing: 0.02em; }
        .receipt-meta { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; margin-top: 8px; }
        .receipt-meta > div { display: flex; flex-direction: column; }
        .receipt-meta dt { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b; }
        .receipt-meta dd { font-size: 13px; font-weight: 600; color: #0f172a; }

        .receipt-section { break-inside: avoid; margin-bottom: 16px; }
        .receipt-section h2 {
          font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #0f172a;
          border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; margin-bottom: 8px;
        }
        .receipt-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 24px; }
        .receipt-row { display: flex; align-items: baseline; gap: 8px; }
        .receipt-row dt { width: 46%; flex: none; font-size: 12px; color: #475569; }
        .receipt-row dd { flex: 1; font-size: 13px; font-weight: 500; color: #0f172a; overflow-wrap: anywhere; }

        .receipt-photos { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
        .receipt-subhead { font-size: 11px; font-weight: 600; color: #334155; margin: 8px 0 6px; }
        .receipt-item-photos { break-inside: avoid; }
        .receipt-photo { break-inside: avoid; text-align: center; }
        .receipt-photo img { width: 100%; max-width: 120px; border: 1px solid #cbd5e1; border-radius: 3px; }
        .receipt-photo span { display: block; margin-top: 3px; font-size: 11px; color: #475569; }
        .receipt-notes { font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
        .receipt-empty { font-size: 12px; color: #64748b; }

        .receipt-signatures { break-inside: avoid; display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 32px; margin-top: 40px; }
        .receipt-sign-line { border-bottom: 1px solid #0f172a; height: 42px; }
        .receipt-sign-label { font-size: 12px; font-weight: 600; color: #0f172a; margin-top: 6px; }
        .receipt-sign-note { font-size: 10px; color: #64748b; }

        @media print {
          @page { size: A4; margin: 12mm; }
          html, body { background: #fff !important; }
          body * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          .receipt-toolbar { display: none !important; }
          .receipt-root { padding: 0 !important; margin: 0 !important; background: #fff !important; }
          .receipt-sheet { box-shadow: none; max-width: none; padding: 0; border-radius: 0; }
          .receipt-photo img { width: 52mm; }
          .receipt-section.receipt-photos-section { break-inside: auto; }
          .receipt-row, .receipt-photo, .receipt-section { break-inside: avoid; }
        }
      `}</style>
    </div>
  )
}
