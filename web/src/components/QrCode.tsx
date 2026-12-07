import { useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { cn } from '@/lib/utils'

export interface QrCodeProps {
  /** Exactly the string encoded in the QR — a `HVS1:…` token, never a URL. */
  value: string
  /**
   * Rendered edge length. A number is pixels (screen use); a CSS length string is used verbatim,
   * so a printed sticker passes `"22mm"` and gets a vector box of exactly 22 × 22 mm.
   */
  size?: number | string
  className?: string
  /** Accessible name; defaults to a generic "QR code". */
  title?: string
}

const SVG_OPTS = {
  type: 'svg' as const,
  // One module of white quiet zone on every side — the minimum that still scans when printed.
  margin: 1,
  // Level M survives a scratched or dirty sticker (the reason labels carry the code twice).
  errorCorrectionLevel: 'M' as const,
  color: { dark: '#000000', light: '#ffffff' },
}

/**
 * A QR code rendered as inline SVG (never a canvas): vectors stay crisp at any print DPI, and the
 * markup is inline so a label can be printed without waiting for an image to load.
 *
 * qrcode's SVG renderer emits one crisp-edges stroke path over a module-unit viewBox, so scaling it
 * with CSS (mm in print) keeps the modules square and sharp.
 */
export default function QrCode({ value, size = 96, className, title = 'QR code' }: QrCodeProps) {
  const [svg, setSvg] = useState<string>('')
  const [failed, setFailed] = useState(false)
  const lastValue = useRef<string>('')

  useEffect(() => {
    let alive = true
    if (!value) {
      setSvg('')
      return
    }
    if (value === lastValue.current && svg) return
    QRCode.toString(value, SVG_OPTS)
      .then((markup) => {
        if (!alive) return
        lastValue.current = value
        setSvg(markup)
        setFailed(false)
      })
      .catch(() => {
        if (!alive) return
        setSvg('')
        setFailed(true)
      })
    return () => {
      alive = false
    }
    // `svg` is intentionally not a dependency: it only guards the re-render after the state update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  const box = useMemo(
    () => (typeof size === 'number' ? { width: `${size}px`, height: `${size}px` } : { width: size, height: size }),
    [size],
  )

  return (
    <span
      className={cn('qr-code inline-block shrink-0 bg-white leading-none', className)}
      style={box}
      role="img"
      aria-label={title}
      data-qr-value={value}
    >
      {svg ? (
        <span
          className="block h-full w-full [&>svg]:h-full [&>svg]:w-full [&>svg]:block"
          // The markup is produced locally by qrcode from our own token — never user HTML.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <span className="block h-full w-full bg-slate-100" aria-hidden="true" />
      )}
      {failed && <span className="sr-only">The QR code could not be generated.</span>}
    </span>
  )
}
