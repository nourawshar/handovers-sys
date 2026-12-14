import i18n from '@/i18n'
import { useAuthStore } from '@/store/auth'

export const API_BASE = '/api/v1'

/** One entry of the server's `error.details` array (`{ path, message }`, plus `key`/`params` when the field's reason is translatable). */
export interface FieldErrorDetail {
  path: string
  message: string
  key?: string
  params?: Record<string, unknown>
}

/** What a component's `t` looks like — only the part `errorText` needs (any `useTranslation()` `t` fits). */
// `options` is deliberately loose: i18next's `TFunction` and a plain `(key, params) => string` must both fit.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ErrorTranslator = (key: string, options?: any) => string

/**
 * A translatable error identity: the `key`/`params` pair the server sends (Phase 15 BE-E) plus the
 * English `message` it sent alongside. Rendered by `errorText`.
 */
export interface ErrorIdentity {
  key?: string
  params?: Record<string, unknown>
  message?: string
}

/** One `details[]` entry as the banner lists it: the dotted `path` plus its translatable identity. */
export interface FieldErrorInfo extends ErrorIdentity {
  path: string
}

/**
 * Every failed request is an `ApiError`. It carries:
 *  - `status`      — HTTP status (0 when the request never reached the server),
 *  - `code`        — the server envelope's `error.code` (VALIDATION_ERROR, CONFLICT, NOT_FOUND, FORBIDDEN, …),
 *  - `message`     — a human sentence, already translated by code (see `humanMessage`),
 *  - `key`/`params`— the translatable identity (Phase 15): `error.key` + `error.params`. Absent on a
 *                    message the server did not convert, which then falls back to its English text,
 *  - `serverMessage` — the sentence the server itself sent (kept even when `message` replaced it),
 *  - `fieldErrors` — `details` keyed by their dotted `path`, so a form can `setError(pathOnForm, …)`,
 *  - `fieldInfos`  — the same `details` in order, with each entry's own `key`/`params` for `errorText`,
 *  - `details`     — the raw parsed body (kept for callers that need more than the mapped fields).
 *
 * Show one with `errorText(err, t)` — never `err.message` directly, or a Turkish/Arabic user reads English.
 */
export class ApiError extends Error {
  status: number
  code?: string
  details?: unknown
  fieldErrors: Record<string, string>
  key?: string
  params?: Record<string, unknown>
  serverMessage?: string
  fieldInfos: FieldErrorInfo[]

  constructor(
    status: number,
    message: string,
    details?: unknown,
    code?: string,
    fieldErrors: Record<string, string> = {},
    extra: { key?: string; params?: Record<string, unknown>; serverMessage?: string; fieldInfos?: FieldErrorInfo[] } = {},
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
    this.fieldErrors = fieldErrors
    this.key = extra.key
    this.params = extra.params
    this.serverMessage = extra.serverMessage
    this.fieldInfos = extra.fieldInfos ?? []
  }

  /** True when the server told us which fields are wrong (VALIDATION_ERROR / CONFLICT with details). */
  get hasFieldErrors(): boolean {
    return Object.keys(this.fieldErrors).length > 0
  }
}

/**
 * A file fetch that kept its metadata (Phase 25 FE-25A): the bytes, the name the server gave the
 * file in `Content-Disposition`, and the row count it reported in `X-Export-Rows` (null when the
 * endpoint does not say). Both are advisory — the caller always has a fallback.
 */
export interface DownloadedFile {
  blob: Blob
  filename: string | null
  rows: number | null
}

/* ───────────────────────────── translated errors (Phase 15 FE-E) ───────────────────────────── */

/** The namespace that mirrors `server/src/utils/errorKeys.js`: one entry per server key, in en/tr/ar. */
const ERRORS_NS = 'errors'

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Is `key` in the catalogue? A key the server knows but the client catalogue does not (yet) is shown as
 * its English server `message` instead, so a new backend error never renders as a dotted path.
 */
export function hasErrorKey(key: string | undefined | null): boolean {
  if (!key) return false
  try {
    return i18n.exists(`${ERRORS_NS}:${key}`)
  } catch {
    return false
  }
}

/** `t('errors.<key>', params)`, or null when the key is unknown / rendering fails — never throws. */
function translated(key: string, params: Record<string, unknown> | undefined, t?: ErrorTranslator): string | null {
  if (!hasErrorKey(key)) return null
  try {
    const tf: ErrorTranslator = t ?? ((k, o) => i18n.t(k, o) as string)
    const text = tf(`${ERRORS_NS}:${key}`, isRecord(params) ? params : {})
    // A missing key renders as its dotted path (or ⟦ns:key⟧ in dev) — never show that to a user.
    if (typeof text !== 'string' || !text.trim() || text.includes(`⟦${ERRORS_NS}:`)) return null
    return text
  } catch {
    return null
  }
}

const asIdentity = (v: unknown): ErrorIdentity | null => (isRecord(v) ? (v as ErrorIdentity) : null)

function genericText(t?: ErrorTranslator): string {
  return translated('generic', undefined, t) ?? translated('generic', undefined, undefined) ?? 'Something went wrong'
}

/**
 * The ONE way to turn a thrown error into text for the user (Phase 15 FE-E):
 *
 *   key exists in `errors.json`  →  that sentence, in the user's language, with `params` interpolated
 *   else the English message     →  what the server sent (an unconverted message shows as English, never blank)
 *   else                         →  a generic translated line
 *
 * Never throws: an unknown key, a missing param or a broken translation falls through to the next step.
 * Pass the component's own `t` so the string re-renders when the language changes.
 */
export function errorText(error: unknown, t?: ErrorTranslator): string {
  const identity = error instanceof ApiError ? error : asIdentity(error)
  if (identity) {
    const key = typeof identity.key === 'string' ? identity.key : undefined
    const params = isRecord(identity.params) ? identity.params : undefined
    const byKey = key ? translated(key, params, t) : null
    if (byKey) return byKey
    const server = error instanceof ApiError ? error.serverMessage : undefined
    const message = typeof identity.message === 'string' ? identity.message : undefined
    if (error instanceof ApiError && error.status === 0) {
      const offline = translated('networkError', undefined, t)
      if (offline) return offline
    }
    if (message?.trim()) return message
    if (server?.trim() && server !== message) return server
    return genericText(t)
  }
  if (error instanceof Error) return error.message?.trim() || genericText(t)
  if (typeof error === 'string' && error.trim()) return error.trim()
  return genericText(t)
}

/** The localized reason of one `details[]` entry (`path` + its own key or English message). */
export function fieldErrorText(detail: ErrorIdentity, t?: ErrorTranslator): string {
  return errorText(detail, t)
}


type Query = Record<string, string | number | boolean | null | undefined>

function qs(query?: Query) {
  if (!query) return ''
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    p.set(k, String(v))
  }
  const s = p.toString()
  return s ? `?${s}` : ''
}

async function parse(res: Response) {
  const text = await res.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** The human message to show per error code (spec C1). Anything unknown falls back to the server text. */
function humanMessage(status: number, code: string | undefined, serverMessage: string | undefined): string {
  if (status === 0) return 'The server did not answer. Is the API running?'
  switch (code) {
    case 'VALIDATION_ERROR':
      return 'Check the highlighted fields'
    case 'FORBIDDEN':
      return "You don't have permission for this action"
    case 'UNAUTHORIZED':
      return 'Your session expired, sign in again'
    case 'CONFLICT':
    case 'NOT_FOUND':
      // These spell out exactly what conflicted / was missing — never replace them.
      return serverMessage || (code === 'CONFLICT' ? 'This change conflicts with the current data' : 'The requested record was not found')
    default:
      break
  }
  if (status === 401) return serverMessage || 'Your session expired, sign in again'
  if (status === 403) return "You don't have permission for this action"
  return serverMessage || `Request failed (${status})`
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
}

/**
 * Turn a parsed error body into an `ApiError`. Understands the standard envelope
 * `{ error: { code, message, key?, params?, details: [{ path, message, key?, params? }] } }` and keeps
 * working with the older shapes (`{ message }`, `{ error: 'text' }`, a bare string) so nothing regresses.
 */
export function toApiError(status: number, body: unknown): ApiError {
  const root = asRecord(body)
  const envelope = asRecord(root?.error)
  const code = (typeof envelope?.code === 'string' ? envelope.code : undefined) ?? (status === 401 ? 'UNAUTHORIZED' : undefined)
  const rawDetails = envelope?.details
  const serverMessage =
    (typeof envelope?.message === 'string' ? envelope.message : undefined) ??
    (typeof root?.message === 'string' ? root.message : undefined) ??
    (typeof root?.error === 'string' ? root.error : undefined) ??
    (typeof body === 'string' && body.trim() ? body.trim().slice(0, 300) : undefined)

  // Phase 15: the translatable identity of the failure (`errorKeys.js`), when the server converted it.
  const key = typeof envelope?.key === 'string' ? envelope.key : undefined
  const params = isRecord(envelope?.params) ? envelope.params : undefined

  const fieldErrors: Record<string, string> = {}
  const fieldInfos: FieldErrorInfo[] = []
  if (Array.isArray(rawDetails)) {
    for (const d of rawDetails) {
      const item = asRecord(d) as Partial<FieldErrorDetail> | null
      const path = typeof item?.path === 'string' ? item.path : undefined
      const message = typeof item?.message === 'string' ? item.message : undefined
      if (!path || !message) continue
      const itemKey = typeof item?.key === 'string' ? item.key : undefined
      const itemParams = isRecord(item?.params) ? item.params : undefined
      fieldInfos.push({ path, message, key: itemKey, params: itemParams })
      // Keep a dotted path as-is; a field reported twice keeps both messages.
      fieldErrors[path] = fieldErrors[path] ? `${fieldErrors[path]}; ${message}` : message
    }
  }

  return new ApiError(status, humanMessage(status, code, serverMessage), body, code, fieldErrors, {
    key,
    params,
    serverMessage,
    fieldInfos,
  })
}

// Single-flight refresh so parallel 401s trigger only one rotation of the refresh cookie.
let refreshing: Promise<boolean> | null = null
function refreshSession(): Promise<boolean> {
  if (!refreshing) {
    refreshing = fetch(`${API_BASE}/auth/refresh`, { method: 'POST', credentials: 'include' })
      .then((r) => r.ok)
      .catch(() => false)
      .finally(() => {
        refreshing = null
      })
  }
  return refreshing
}

/** The 401 that survives a refresh attempt: the session is really gone. */
function sessionExpired(): ApiError {
  useAuthStore.getState().clear()
  return new ApiError(401, 'Your session expired, sign in again', undefined, 'UNAUTHORIZED')
}

interface RequestOpts {
  method?: string
  query?: Query
  body?: unknown
  form?: FormData
  /** skip the automatic refresh/logout handling (used by auth endpoints) */
  noAuthRetry?: boolean
}

export async function request<T = unknown>(path: string, opts: RequestOpts = {}): Promise<T> {
  const { method = 'GET', query, body, form, noAuthRetry } = opts
  const doFetch = () =>
    fetch(`${API_BASE}${path}${qs(query)}`, {
      method,
      credentials: 'include', // HttpOnly access/refresh cookies
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
    })

  let res: Response
  try {
    res = await doFetch()
  } catch {
    throw new ApiError(0, 'The server did not answer. Is the API running?', undefined, 'NETWORK_ERROR')
  }

  if (res.status === 401 && !noAuthRetry) {
    const ok = await refreshSession()
    if (ok) {
      res = await doFetch()
    }
    if (res.status === 401) throw sessionExpired()
  }

  const data = await parse(res)
  if (!res.ok) throw toApiError(res.status, data)
  return data as T
}

/**
 * The filename a `Content-Disposition` header names: `attachment; filename="assets-2026-12-14.csv"`.
 * RFC 5987's `filename*=UTF-8''…` wins when both are present (it is the one that survives non-ASCII
 * names); an unparseable header simply means "no filename" and the caller falls back to its own.
 */
function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null
  const unquote = (v: string) => v.trim().replace(/^"|"$/g, '')
  const extended = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header)
  if (extended) {
    const raw = unquote(extended[1])
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header)
  return plain ? unquote(plain[1]) : null
}

/**
 * Fetch a file endpoint and hand back the Response — the shared half of `download` and `downloadFile`
 * (Phase 25 FE-25A). Same 401 refresh/logout handling as `request`, and the same `ApiError` on a
 * refusal, so an endpoint's translated key (`errors.<key>`) reaches the page either way.
 */
async function fetchFile(path: string, query: Query, accept: string): Promise<Response> {
  const doFetch = () =>
    fetch(`${API_BASE}${path}${qs(query)}`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: accept },
    })
  let res: Response
  try {
    res = await doFetch()
  } catch {
    throw new ApiError(0, 'The server did not answer. Is the API running?', undefined, 'NETWORK_ERROR')
  }
  if (res.status === 401) {
    const ok = await refreshSession()
    if (ok) res = await doFetch()
    if (res.status === 401) throw sessionExpired()
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let body: unknown = text
    try { body = JSON.parse(text) } catch { /* keep the raw text */ }
    const err = toApiError(res.status, body)
    if (err.message.startsWith('Request failed (')) err.message = `Export failed (${res.status})`
    throw err
  }
  return res
}

export const api = {
  get: <T = unknown>(path: string, query?: Query) => request<T>(path, { query }),
  // Auth endpoints opt out of the refresh/redirect handling: a 401 there means "wrong password", not "expired".
  post: <T = unknown>(path: string, body?: unknown, opts?: RequestOpts) =>
    request<T>(path, { ...opts, method: 'POST', body: body ?? (opts?.form ? undefined : {}) }),
  patch: <T = unknown>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body }),
  del: <T = unknown>(path: string) => request<T>(path, { method: 'DELETE' }),
  upload: <T = unknown>(path: string, form: FormData) => request<T>(path, { method: 'POST', form }),
  /**
   * Fetch a file (blob) endpoint — the export endpoints return a download, not JSON, so the normal
   * `request`/`get` JSON parser can't be used. Handles the 401 refresh like `request` does.
   */
  download: async (path: string, query: Query, accept: string): Promise<Blob> =>
    (await fetchFile(path, query, accept)).blob(),
  /**
   * Phase 25 FE-25A — the same file fetch, but it keeps what the response's headers say about the
   * file: the name the server gave it (`Content-Disposition`) and the row count it reports
   * (`X-Export-Rows`, sent by GET /assets/export). `download` stays as it was for the reports.
   */
  downloadFile: async (path: string, query: Query, accept: string): Promise<DownloadedFile> => {
    const res = await fetchFile(path, query, accept)
    const rowsHeader = res.headers.get('X-Export-Rows')?.trim() ?? ''
    return {
      blob: await res.blob(),
      filename: filenameFromDisposition(res.headers.get('Content-Disposition')),
      rows: /^\d+$/.test(rowsHeader) ? Number(rowsHeader) : null,
    }
  },
}
