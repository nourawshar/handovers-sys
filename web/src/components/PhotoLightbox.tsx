/**
 * PhotoLightbox — full-screen image viewer with zoom, pan and next/previous.
 *
 * Photos in this app are small thumbnails (a 100 px square in the asset gallery, a 2-column grid on the
 * return record). Reading anything on them — an IMEI sticker, a scratch, a chat count on a screenshot —
 * meant opening the image in a new tab. This overlay stays on the page:
 *   - wheel to zoom, double-click to toggle 1× / 2.5×, buttons for + / − / reset;
 *   - drag to pan while zoomed (pointer capture, so dragging outside the image still works);
 *   - ← / → to move through the gallery, Esc to close, + / − / 0 as keyboard zoom;
 *   - a title bar showing `n of N` and the caption when the caller passes one.
 * Print styles are untouched: the overlay is `fixed` and only rendered while open.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'

export interface LightboxItem {
  url: string
  alt?: string
  caption?: string
}

const MAX_SCALE = 6

export default function PhotoLightbox({ items, index, onIndex, onClose }: {
  items: LightboxItem[]
  index: number
  onIndex: (i: number) => void
  onClose: () => void
}) {
  const [scale, setScale] = useState(1)
  const [pos, setPos] = useState({ x: 0, y: 0 })
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const item = items[index]

  const reset = useCallback(() => { setScale(1); setPos({ x: 0, y: 0 }) }, [])
  useEffect(() => { reset() }, [index, reset])

  const zoom = useCallback((factor: number) => {
    setScale((s) => {
      const next = Math.min(MAX_SCALE, Math.max(1, s * factor))
      if (next === 1) setPos({ x: 0, y: 0 })
      return next
    })
  }, [])

  const step = useCallback((dir: 1 | -1) => {
    if (items.length < 2) return
    onIndex((index + dir + items.length) % items.length)
  }, [index, items.length, onIndex])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return }
      if (e.key === 'ArrowRight') { step(1); return }
      if (e.key === 'ArrowLeft') { step(-1); return }
      if (e.key === '+' || e.key === '=') { e.preventDefault(); zoom(1.25); return }
      if (e.key === '-') { e.preventDefault(); zoom(1 / 1.25); return }
      if (e.key === '0') { reset() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, step, zoom, reset])

  if (!item) return null

  const onPointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (scale === 1) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY, ox: pos.x, oy: pos.y }
  }
  const onPointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!drag.current) return
    setPos({ x: drag.current.ox + (e.clientX - drag.current.x), y: drag.current.oy + (e.clientY - drag.current.y) })
  }
  const endDrag = () => { drag.current = null }

  return (
    <div
      className="fixed inset-0 z-[70] flex flex-col bg-black/90"
      role="dialog"
      aria-modal="true"
      aria-label={item.alt ?? 'photo'}
      onClick={onClose}
      data-testid="photo-lightbox"
    >
      <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-slate-200" onClick={(e) => e.stopPropagation()}>
        <span className="truncate">
          {items.length > 1 && <span className="me-2 font-mono text-xs text-slate-400">{index + 1} / {items.length}</span>}
          {item.caption ?? ''}
        </span>
        <div className="flex items-center gap-1">
          <button type="button" className="rounded-lg p-2 hover:bg-white/10" onClick={() => zoom(1 / 1.25)} aria-label="Zoom out" title="−">
            <ZoomOut className="h-5 w-5" />
          </button>
          <span className="w-12 text-center font-mono text-xs text-slate-300">{Math.round(scale * 100)}%</span>
          <button type="button" className="rounded-lg p-2 hover:bg-white/10" onClick={() => zoom(1.25)} aria-label="Zoom in" title="+">
            <ZoomIn className="h-5 w-5" />
          </button>
          <button type="button" className="rounded-lg p-2 hover:bg-white/10" onClick={reset} aria-label="Reset zoom" title="0">
            <RotateCcw className="h-5 w-5" />
          </button>
          <button type="button" className="ms-2 rounded-lg p-2 hover:bg-white/10" onClick={onClose} aria-label="Close" title="Esc">
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      <div
        className="relative flex flex-1 items-center justify-center overflow-hidden"
        onWheel={(e) => { e.preventDefault(); zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15) }}
        onDoubleClick={(e) => { e.stopPropagation(); scale > 1 ? reset() : setScale(2.5) }}
      >
        {items.length > 1 && (
          <button
            type="button"
            className="absolute start-2 z-10 rounded-full bg-black/50 p-2 text-white hover:bg-black/70"
            onClick={(e) => { e.stopPropagation(); step(-1) }}
            aria-label="Previous photo"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>
        )}
        <img
          key={item.url}
          src={item.url}
          alt={item.alt ?? ''}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          draggable={false}
          style={{ transform: `translate(${pos.x}px, ${pos.y}px) scale(${scale})`, cursor: scale > 1 ? 'grab' : 'zoom-in' }}
          className="max-h-full max-w-full select-none rounded-lg transition-transform duration-75"
        />
        {items.length > 1 && (
          <button
            type="button"
            className="absolute end-2 z-10 rounded-full bg-black/50 p-2 text-white hover:bg-black/70"
            onClick={(e) => { e.stopPropagation(); step(1) }}
            aria-label="Next photo"
          >
            <ChevronRight className="h-6 w-6" />
          </button>
        )}
      </div>
    </div>
  )
}
