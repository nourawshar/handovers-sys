import { AlertCircle, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { ApiError, errorText, fieldErrorText } from '@/api/client'

/**
 * Pull a human message (and any field details) out of whatever a mutation threw — through `errorText`,
 * so a keyed server error reads in the user's language and an unkeyed one keeps its English sentence.
 */
function readError(error: unknown, t: (key: string, options?: Record<string, unknown>) => string): { message: string; fields: [string, string][] } {
  const message = errorText(error, t)
  if (error instanceof ApiError) {
    // `fieldInfos` keeps each entry's own key/params (Phase 15); fall back to the flat map for the old shape.
    const fields: [string, string][] = error.fieldInfos.length
      ? error.fieldInfos.map((f) => [f.path, fieldErrorText(f, t)])
      : Object.entries(error.fieldErrors)
    return { message, fields }
  }
  return { message, fields: [] }
}

/**
 * The one error surface of the app: a dismissible red banner (`role="alert"`) that shows the
 * human message for the failed call plus, when the server sent `details`, the field-level reasons.
 * Rendering nothing when `error` is null keeps call sites terse:
 *
 *   <ApiErrorBanner error={save.isError ? save.error : null} onDismiss={() => save.reset()} />
 *
 * Both the message and the field reasons are rendered by `errorText`, so the banner is the single place
 * that decides how a server error is worded in en / tr / ar.
 */
export function ApiErrorBanner({ error, onDismiss, className, title }: {
  error: unknown
  /** Called when the user dismisses it. Omit to keep the banner without a close button. */
  onDismiss?: () => void
  className?: string
  /** Optional short heading, e.g. "Could not save the asset". */
  title?: string
}) {
  const { t } = useTranslation('common')
  if (!error) return null
  const { message, fields } = readError(error, t)
  return (
    <div
      role="alert"
      className={cn('flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300', className)}
    >
      <AlertCircle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-red-500" />
      <div className="min-w-0 flex-1">
        {title && <p className="font-medium">{title}</p>}
        <p className={cn(title && 'mt-0.5')}>{message || t('somethingWentWrong')}</p>
        {fields.length > 0 && (
          <ul className="mt-1.5 list-disc space-y-0.5 ps-4 text-xs text-red-700 dark:text-red-300">
            {fields.map(([path, msg]) => (
              <li key={path}>
                <span className="font-mono">{path}</span> — {msg}
              </li>
            ))}
          </ul>
        )}
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t('dismiss')}
          className="shrink-0 rounded p-0.5 text-red-500 transition hover:bg-red-100 hover:text-red-700 dark:hover:bg-red-500/20 dark:hover:text-red-300"
        >
          <X className="h-4 w-4" />
        </button>
      )}
    </div>
  )
}
