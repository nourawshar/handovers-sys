import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import jsQR from 'jsqr'
import { Camera, CameraOff, Clock, QrCode, RotateCcw, Search, X } from 'lucide-react'
import { ApiError } from '@/api/client'
import { useScanResolve, type ScanHit } from '@/api/hooks'
import { Badge, Button, Input, StatusBadge } from '@/components/ui'
import { cn, fmtDate } from '@/lib/utils'

/**
 * Phase 11 FE-Q2 — the in-app scanner.
 *
 * One box that accepts everything a sticker, a person or a camera can produce: the `HVS1:ASSET:<uuid>` /
 * `HVS1:ASSIGN:<uuid>` token, an asset code (PHN-000005), an assignment code (A-000001), an IMEI, a serial
 * or an id. The server owns resolution (GET /scan/resolve) and the room scope, so this page only renders
 * what it answers — it never guesses a record from a code on its own.
 *
 * The manual path is the primary one and works today on plain http: it uses no browser API that needs
 * HTTPS. The camera is a strictly additive extra: a button (never autoplay), a clear notice when the
 * page is not a secure context, and no unhandled error whatever the browser does with getUserMedia.
 */

const SCAN_PROMPT = 'Scan or type: asset code, assignment code, IMEI, serial or id'
const HTTPS_NOTICE = 'The camera needs HTTPS. Until the app is hosted, use the box above — the same codes work.'
/** One QR sitting in front of the lens must not fire ten times: the same text is ignored for 3 s. */
const COOLDOWN_MS = 3_000
/** ~4 decode attempts a second keeps a phone cool and still feels instant. */
const FRAME_MS = 250
const RECENT_MAX = 10

type CameraState = 'idle' | 'starting' | 'running' | 'error'

/** The bits of the BarcodeDetector API we use (it has no TypeScript lib representation here). */
interface BarcodeDetectorLike {
  detect: (source: CanvasImageSource) => Promise<{ rawValue: string }[]>
}
type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => BarcodeDetectorLike

function barcodeDetectorCtor(): BarcodeDetectorCtor | null {
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
  return typeof ctor === 'function' ? ctor : null
}

/** `null`/`''` vanish from the card instead of printing an empty "—" line. */
const text = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v))

interface MetaLine { label: string; value: string }

/** The 2–4 meta lines under a card: what an operator needs to know before opening the record. */
function metaLines(hit: ScanHit): MetaLine[] {
  const m = (hit.meta ?? {}) as Record<string, unknown>
  if (hit.type === 'ASSET') {
    return [
      { label: 'Condition', value: text(m.condition) },
      { label: 'Category', value: text(m.category) },
      { label: 'Room', value: text(m.room) },
      { label: 'Held by', value: text(m.holder) ?? 'Nobody' },
    ].filter((l): l is MetaLine => !!l.value)
  }
  const items = Array.isArray(m.firstItems) ? (m.firstItems as unknown[]).map(String) : []
  const count = typeof m.itemCount === 'number' ? m.itemCount : items.length
  return [
    { label: 'Employee', value: text(m.employee) },
    { label: 'Department', value: text(m.department) },
    { label: 'Room', value: text(m.room) },
    { label: 'Items', value: count ? `${count} item${count === 1 ? '' : 's'}${items.length ? ` · ${items.join(', ')}` : ''}` : null },
    { label: 'Assigned', value: text(m.assignedAt) ? fmtDate(String(m.assignedAt)) : null },
    { label: 'Returned', value: text(m.returnedAt) ? fmtDate(String(m.returnedAt)) : null },
  ].filter((l): l is MetaLine => !!l.value)
}

function ResultCard({ hit, onOpen, onAgain }: { hit: ScanHit; onOpen: (hit: ScanHit) => void; onAgain: () => void }) {
  const lines = metaLines(hit)
  return (
    <div className="card overflow-hidden" aria-live="polite">
      <button
        type="button"
        onClick={() => onOpen(hit)}
        className="block w-full px-5 py-4 text-left transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
        aria-label={`Open ${hit.type === 'ASSET' ? 'asset' : 'assignment'} ${hit.code}`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <Badge tone={hit.type === 'ASSET' ? 'blue' : 'violet'}>{hit.type === 'ASSET' ? 'Asset' : 'Assignment'}</Badge>
            <p className="mt-2 truncate text-lg font-semibold text-slate-900">{hit.title}</p>
            <p className="truncate text-sm text-slate-500">{hit.subtitle}</p>
          </div>
          <StatusBadge value={hit.status} />
        </div>
        {lines.length > 0 && (
          <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            {lines.map((l) => (
              <div key={l.label} className="flex gap-2">
                <dt className="shrink-0 text-slate-500">{l.label}:</dt>
                <dd className="min-w-0 truncate text-slate-800">{l.value}</dd>
              </div>
            ))}
          </dl>
        )}
        <p className="mt-3 text-xs font-medium text-brand-700">Tap the card to open {hit.code} →</p>
      </button>
      <div className="flex items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-2.5">
        <Button size="sm" variant="secondary" onClick={onAgain}><RotateCcw className="h-4 w-4" /> Scan again</Button>
        <span className="font-mono text-xs text-slate-400">{hit.code}</span>
      </div>
    </div>
  )
}

export interface ScanPanelProps {
  /** `false` when embedded in another page: the page supplies its own title. */
  heading?: boolean
  /** Start typing straight away (the standalone page does; a dashboard should not steal focus). */
  autoFocus?: boolean
  className?: string
}

export default function ScanPanel({ heading = true, autoFocus = true, className }: ScanPanelProps) {
  const nav = useNavigate()
  const { mutateAsync: resolve } = useScanResolve()

  const [query, setQuery] = useState('')
  const [result, setResult] = useState<ScanHit | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [recent, setRecent] = useState<ScanHit[]>([])

  const [camera, setCamera] = useState<CameraState>('idle')
  const [cameraError, setCameraError] = useState<string | null>(null)
  // Decided once: the notice replaces the camera controls for good on a plain-http page.
  const [secure] = useState(() => typeof window !== 'undefined' && window.isSecureContext)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const frameRef = useRef<number | null>(null)
  const detectorRef = useRef<BarcodeDetectorLike | null>(null)
  const cooldownRef = useRef<{ text: string; at: number } | null>(null)
  const lastFrameAt = useRef(0)
  const decoding = useRef(false)

  const stopTracks = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    const stream = streamRef.current
    streamRef.current = null
    stream?.getTracks().forEach((t) => t.stop())
    const video = videoRef.current
    if (video) {
      video.pause()
      video.srcObject = null
    }
    detectorRef.current = null
  }, [])

  const stopCamera = useCallback(() => {
    stopTracks()
    setCamera('idle')
  }, [stopTracks])

  // Never leave the lens (and the LED) on after the page is left.
  useEffect(() => () => stopTracks(), [stopTracks])

  const runResolve = useCallback(
    async (raw: string) => {
      const q = raw.trim()
      if (!q) return
      setQuery(q)
      setBusy(true)
      setErrorText(null)
      setResult(null)
      try {
        const hit = await resolve(q)
        setResult(hit)
        setRecent((prev) => [hit, ...prev.filter((p) => !(p.id === hit.id && p.type === hit.type))].slice(0, RECENT_MAX))
      } catch (err) {
        // A 404 keeps the server's sentence ("Nothing matches "…". Try the asset code…").
        setErrorText(err instanceof ApiError ? err.message : (err as Error)?.message || 'Could not resolve that code.')
      } finally {
        setBusy(false)
      }
    },
    [resolve],
  )

  /** One decoded frame → the acceptance rules (3 s same-text cooldown, camera off, then resolve). */
  const acceptScanned = useCallback(
    (scanned: string) => {
      const value = scanned.trim()
      if (!value) return
      const now = Date.now()
      const last = cooldownRef.current
      if (last && last.text === value && now - last.at < COOLDOWN_MS) return
      cooldownRef.current = { text: value, at: now }
      stopCamera()
      void runResolve(value)
    },
    [runResolve, stopCamera],
  )

  const readFrame = useCallback(async (video: HTMLVideoElement, canvas: HTMLCanvasElement): Promise<string | null> => {
    const w = video.videoWidth
    const h = video.videoHeight
    if (!w || !h) return null
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(video, 0, 0, w, h)

    // Native detector first (much faster on Android/iOS Chrome); jsQR is the universal fallback.
    const detector = detectorRef.current
    if (detector) {
      try {
        const found = await detector.detect(canvas)
        const raw = found.find((c) => c?.rawValue)?.rawValue
        if (raw) return raw
      } catch {
        /* an unsupported source or a busy decoder: fall through to jsQR for this frame */
      }
    }
    const img = ctx.getImageData(0, 0, w, h)
    return jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' })?.data ?? null
  }, [])

  const startCamera = useCallback(async () => {
    setCameraError(null)
    setErrorText(null)
    if (!secure) {
      setCamera('idle')
      return
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamera('error')
      setCameraError('This browser cannot open a camera here. Type the code in the box above instead.')
      return
    }
    setCamera('starting')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      streamRef.current = stream
      // The browser can end a track on its own (phone locked, permission revoked, camera taken by
      // another app). Fall back to the idle panel instead of showing a frozen preview forever.
      stream.getTracks().forEach((track) => {
        track.addEventListener('ended', () => {
          if (streamRef.current === stream) stopCamera()
        })
      })
      const video = videoRef.current
      if (!video) {
        stopTracks()
        setCamera('idle')
        return
      }
      video.srcObject = stream
      try {
        await video.play()
      } catch {
        /* play() can be refused before a gesture on some browsers; frames still arrive once it starts */
      }
      const Ctor = barcodeDetectorCtor()
      detectorRef.current = Ctor ? new Ctor({ formats: ['qr_code'] }) : null
      setCamera('running')

      const tick = async () => {
        frameRef.current = null
        if (!streamRef.current) return
        const v = videoRef.current
        const c = canvasRef.current
        if (!v || !c) return
        const now = performance.now()
        if (!decoding.current && now - lastFrameAt.current >= FRAME_MS && v.readyState >= 2) {
          lastFrameAt.current = now
          decoding.current = true
          try {
            const raw = await readFrame(v, c)
            if (raw) {
              acceptScanned(raw)
              return // the camera is stopped on a hit; no more frames to read
            }
          } catch {
            /* a dropped frame is never worth an error message */
          } finally {
            decoding.current = false
          }
        }
        if (streamRef.current) frameRef.current = requestAnimationFrame(() => { void tick() })
      }
      frameRef.current = requestAnimationFrame(() => { void tick() })
    } catch (err) {
      stopTracks()
      setCamera('error')
      const name = (err as { name?: string })?.name
      setCameraError(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? 'Camera permission was denied. Allow camera access for this site, then press Try again — or use the box above.'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? 'No usable camera was found on this device. Use the box above.'
            : 'The camera could not start. Press Try again — or use the box above.',
      )
    }
  }, [acceptScanned, readFrame, secure, stopTracks])

  const reset = () => {
    setResult(null)
    setErrorText(null)
    setQuery('')
    setBusy(false)
    cooldownRef.current = null
    stopCamera()
  }

  return (
    <div className={cn('mx-auto max-w-3xl', className)}>
      {heading && (
        <div className="mb-6">
          <h1 className="flex items-center gap-2 text-xl font-semibold text-slate-900 sm:text-2xl">
            <QrCode className="h-6 w-6 text-brand-600" aria-hidden /> Scan
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Point the camera at a sticker, or type the code printed on it. Both answer with the same record.
          </p>
        </div>
      )}

      {/* One box: the manual path is the whole feature on plain http. */}
      <form onSubmit={(e) => { e.preventDefault(); void runResolve(query) }} className="flex flex-col gap-2 sm:flex-row" role="search">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={SCAN_PROMPT}
          aria-label={SCAN_PROMPT}
          autoFocus={autoFocus}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          className="h-12 flex-1 font-mono text-base"
        />
        <Button type="submit" loading={busy} className="h-12 sm:w-32">
          <Search className="h-4 w-4" /> Search
        </Button>
      </form>

      {/* Unknown code → the server's own sentence, inline, in red. */}
      {errorText && (
        <div role="alert" className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          <span className="min-w-0 flex-1">{errorText}</span>
          <button type="button" onClick={() => setErrorText(null)} aria-label="Dismiss" className="shrink-0 rounded p-0.5 text-red-500 hover:bg-red-100">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {result && (
        <div className="mt-4">
          <ResultCard hit={result} onOpen={(hit) => nav(hit.href)} onAgain={reset} />
        </div>
      )}

      {/* Camera panel — additive; the box above never depends on it. */}
      <section className="card mt-4 px-5 py-4" aria-label="Camera">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Camera className="h-4 w-4 text-slate-500" aria-hidden /> Camera
          </h2>
          {secure && (
            camera === 'running'
              ? <Button size="sm" variant="secondary" onClick={stopCamera}><CameraOff className="h-4 w-4" /> Stop camera</Button>
              : <Button size="sm" onClick={() => void startCamera()} loading={camera === 'starting'}><Camera className="h-4 w-4" /> Start camera</Button>
          )}
        </div>

        {!secure ? (
          <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">{HTTPS_NOTICE}</p>
        ) : (
          <>
            {camera === 'error' && (
              <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                <span className="min-w-0 flex-1">{cameraError}</span>
                <Button size="sm" variant="secondary" onClick={() => void startCamera()}>Try again</Button>
              </div>
            )}

            {/* One video element for the whole life of the page: the start routine can always grab the ref.
                Off-state uses sr-only (clipped, still rendered) rather than display:none, so the browser
                keeps decoding frames for the canvas. */}
            <div className={cn('mt-3', camera === 'running' ? 'block' : 'sr-only')}>
              <video
                ref={videoRef}
                muted
                playsInline
                aria-label="Camera preview"
                className={cn('w-full rounded-lg bg-slate-900', camera === 'running' && 'aspect-video object-cover')}
              />
            </div>

            {camera === 'running'
              ? <p className="mt-2 text-xs text-slate-500">Hold the sticker steady in the frame — it reads as soon as a code is recognised.</p>
              : camera !== 'error' && <p className="mt-3 text-sm text-slate-500">The camera stays off until you press Start camera. Typing a code above works without it.</p>}
          </>
        )}

        {/* Frames are decoded here, never shown. */}
        <canvas ref={canvasRef} className="hidden" aria-hidden />
      </section>

      {recent.length > 0 && (
        <section className="mt-4" aria-label="Recent scans">
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-900"><Clock className="h-4 w-4 text-slate-400" aria-hidden /> Recent scans</h2>
          <ul className="divide-y divide-slate-200 overflow-hidden rounded-lg border border-slate-200 bg-white">
            {recent.map((hit) => (
              <li key={`${hit.type}:${hit.id}`}>
                <button
                  type="button"
                  onClick={() => { setErrorText(null); setResult(hit); setQuery(hit.code) }}
                  className={cn('flex w-full items-center gap-3 px-4 py-2.5 text-left transition hover:bg-slate-50',
                    result?.id === hit.id && result?.type === hit.type && 'bg-brand-50')}
                >
                  <Badge tone={hit.type === 'ASSET' ? 'blue' : 'violet'}>{hit.type === 'ASSET' ? 'Asset' : 'Assignment'}</Badge>
                  <span className="min-w-0 flex-1 truncate text-sm text-slate-800">{hit.title}</span>
                  <span className="shrink-0 font-mono text-xs text-slate-400">{hit.code}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
