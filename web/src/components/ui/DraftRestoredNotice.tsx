import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { History, X } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * Inline notice shown when `useDraftPersistence` restored a saved draft.
 *
 * Usage:
 *   const draft = useDraftPersistence('hvs:draft:assign-phone', emptyDraft(), { version: 1 })
 *   {draft.wasRestored && <DraftRestoredNotice onDiscard={draft.discardDraft} />}
 *
 * Accessible as a polite status announcement (`role="status"`, `aria-live="polite"`), so screen
 * readers announce the restore without moving focus. "Discard draft" calls `onDiscard`; the close
 * button dismisses the notice (`onDismiss`) while keeping the restored draft.
 */
export interface DraftRestoredNoticeProps {
  /** Called when the user clicks "Discard draft" (wire to `draft.discardDraft`). */
  onDiscard: () => void
  /** Called when the user closes the notice without discarding. */
  onDismiss?: () => void
  /** Override the default "We restored your draft" message. */
  message?: string
  /** Override the default "Discard draft" action label. */
  discardLabel?: string
  className?: string
}

export function DraftRestoredNotice({
  onDiscard,
  onDismiss,
  message,
  discardLabel,
  className,
}: DraftRestoredNoticeProps) {
  const { t } = useTranslation('common')
  const [hidden, setHidden] = useState(false)
  if (hidden) return null

  const dismiss = () => {
    setHidden(true)
    onDismiss?.()
  }

  const discard = () => {
    onDiscard()
    setHidden(true)
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900',
        'dark:border-amber-400/30 dark:bg-amber-500/10 dark:text-amber-200',
        className,
      )}
    >
      <span className="flex items-center gap-2">
        <History className="h-4 w-4 shrink-0" aria-hidden="true" />
        {message ?? t('draft.restored')}
      </span>
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={discard}
          className="rounded px-2 py-1 text-xs font-medium text-amber-900 underline underline-offset-2 transition hover:bg-amber-100 dark:text-amber-200 dark:hover:bg-amber-500/15"
        >
          {discardLabel ?? t('draft.discard')}
        </button>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t('dismiss')}
          className="rounded p-1 text-amber-700/80 transition hover:bg-amber-100 hover:text-amber-900 dark:text-amber-300 dark:hover:bg-amber-500/15 dark:hover:text-amber-100"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
