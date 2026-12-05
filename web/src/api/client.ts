import { useAuthStore } from '@/store/auth'

export const API_BASE = '/api/v1'

/** One entry of the server's `error.details` array (`{ path, message }`). */
export interface FieldErrorDetail {
  path: string
  message: string
}

/**
 * Every failed request is an `ApiError`. It carries:
 *  - `status`      — HTTP status (0 when the request never reached the server),
 *  - `code`        — the server envelope's `error.code` (VALIDATION_ERROR, CONFLICT, NOT_FOUND, FORBIDDEN, …),
 *  - `message`     — a human sentence, already translated by code (see `humanMessage`),
 *  - `fieldErrors` — `details` keyed by their dotted `path`, so a form can `setError(pathOnForm, …)`,
 *  - `details`     — the raw parsed body (kept for callers that need more than the mapped fields).
 */
export class ApiError extends Error {
  status: number
  code?: string
  details?: unknown
  fieldErrors: Record<string, string>

  constructor(status: number, message: string, details?: unknown, code?: string, fieldErrors: Record<string, string> = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
    this.fieldErrors = fieldErrors
  }

  /** True when the server told us which fields are wrong (VALIDATION_ERROR / CONFLICT with details). */
  get hasFieldErrors(): boolean {
    return Object.keys(this.fieldErrors).length > 0
  }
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
 * `{ error: { code, message, details: [{ path, message }] } }` and keeps working with the older
 * shapes (`{ message }`, `{ error: 'text' }`, a bare string) so nothing regresses.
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

  const fieldErrors: Record<string, string> = {}
  if (Array.isArray(rawDetails)) {
    for (const d of rawDetails) {
      const item = asRecord(d) as Partial<FieldErrorDetail> | null
      const path = typeof item?.path === 'string' ? item.path : undefined
      const message = typeof item?.message === 'string' ? item.message : undefined
      if (!path || !message) continue
      // Keep a dotted path as-is; a field reported twice keeps both messages.
      fieldErrors[path] = fieldErrors[path] ? `${fieldErrors[path]}; ${message}` : message
    }
  }

  return new ApiError(status, humanMessage(status, code, serverMessage), body, code, fieldErrors)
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
  download: async (path: string, query: Query, accept: string): Promise<Blob> => {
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
    return res.blob()
  },
}
