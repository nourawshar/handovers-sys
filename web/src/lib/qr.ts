/**
 * Phase 11 — QR payloads.
 *
 * The QR NEVER contains a URL. It carries a versioned, host-independent token built from the
 * record's permanent id, so a sticker printed today still resolves when the app moves domain:
 *
 *   HVS1:ASSET:<asset uuid>
 *   HVS1:ASSIGN:<assignment uuid>
 *
 * The `HVS1` prefix is the format version — a future payload can be added without invalidating
 * the stickers already on the shelves.
 *
 * Everything here is pure: same input → same output, no I/O, no DOM, no clock.
 */

export type QrKind = 'ASSET' | 'ASSIGN'

export interface ParsedQr {
  /** `null` when the text was only a bare uuid (the record kind is not known yet). */
  kind: QrKind | null
  /** Lower-cased, canonical id. */
  id: string
}

export const QR_VERSION = 'HVS1'
export const ASSET_PREFIX = `${QR_VERSION}:ASSET`
export const ASSIGN_PREFIX = `${QR_VERSION}:ASSIGN`

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/** Normalise an id the way it is printed: trimmed and lower-cased. */
const cleanId = (id: string) => String(id ?? '').trim().toLowerCase()

/** `HVS1:ASSET:<uuid>` — what an asset sticker encodes. */
export function assetToken(assetId: string): string {
  return `${ASSET_PREFIX}:${cleanId(assetId)}`
}

/** `HVS1:ASSIGN:<uuid>` — what an assignment sticker encodes. */
export function assignmentToken(assignmentId: string): string {
  return `${ASSIGN_PREFIX}:${cleanId(assignmentId)}`
}

export function isAssetToken(text: string): boolean {
  return parseToken(text)?.kind === 'ASSET'
}

export function isAssignmentToken(text: string): boolean {
  return parseToken(text)?.kind === 'ASSIGN'
}

/**
 * Tolerant reader for whatever a person (or a camera, or a pasted link) hands us.
 *
 * Accepts:
 *  - `HVS1:ASSET:<uuid>` / `HVS1:ASSIGN:<uuid>`, any capitalisation, extra spaces around the colons;
 *  - the same token embedded anywhere in a longer string (e.g. `https://host/assets/x?t=HVS1:ASSET:<uuid>`);
 *  - a URL whose path carries a uuid (`https://host/assets/<uuid>`) → kind unknown;
 *  - a bare uuid (with or without braces / `urn:uuid:` prefix) → kind unknown;
 *  - percent-encoded text (`HVS1%3AASSET%3A<uuid>`), as a pasted link sometimes is.
 *
 * Returns `null` for anything else (asset codes, IMEIs and serials are the server's job — this
 * helper only understands ids).
 */
export function parseToken(text: string): ParsedQr | null {
  if (text === null || text === undefined) return null
  let raw = String(text).trim()
  if (!raw) return null

  // A pasted URL may arrive percent-encoded; decode once and keep going (never throw on bad input).
  if (/%[0-9a-f]{2}/i.test(raw)) {
    try {
      raw = decodeURIComponent(raw).trim()
    } catch {
      /* keep the raw string */
    }
  }

  // 1. A versioned token, wherever it sits in the string.
  const token = raw.match(/HVS\d+\s*:\s*(ASSET|ASSIGN)\s*:\s*([0-9a-f-]{36})/i)
  if (token) {
    const kind = token[1].toUpperCase() === 'ASSET' ? 'ASSET' : 'ASSIGN'
    const uuid = token[2].match(UUID_RE)
    if (uuid) return { kind, id: uuid[0].toLowerCase() }
  }

  // 2. A bare uuid (possibly wrapped as `urn:uuid:…` or `{…}`).
  const bare = raw.match(UUID_RE)
  if (bare && raw.replace(/^urn:uuid:/i, '').replace(/[{}]/g, '').trim().toLowerCase() === bare[0].toLowerCase()) {
    return { kind: null, id: bare[0].toLowerCase() }
  }

  // 3. A URL carrying a uuid in its path (`/assets/<uuid>`, `/assignments/<uuid>/receipt`).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const pathUuid = raw.split(/[?#]/)[0].match(UUID_RE)
    if (pathUuid) return { kind: null, id: pathUuid[0].toLowerCase() }
  }

  return null
}

/** One-line human description of a token (debug lines, the detail-page hint). */
export function describeToken(text: string): string {
  const p = parseToken(text)
  if (!p) return 'Not a recognisable code'
  if (p.kind === 'ASSET') return `Asset ${p.id}`
  if (p.kind === 'ASSIGN') return `Assignment ${p.id}`
  return `Record ${p.id}`
}
