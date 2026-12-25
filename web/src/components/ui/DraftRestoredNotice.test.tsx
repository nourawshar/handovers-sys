import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DraftRestoredNotice } from '@/components/ui/DraftRestoredNotice'

describe('DraftRestoredNotice', () => {
  afterEach(cleanup)

  it('renders an accessible polite status notice with the restored message and discard action', () => {
    render(<DraftRestoredNotice onDiscard={() => {}} />)
    const notice = screen.getByRole('status')
    expect(notice.getAttribute('aria-live')).toBe('polite')
    expect(notice.textContent).toContain('We restored your draft')
    expect(screen.getByRole('button', { name: 'Discard draft' })).toBeTruthy()
  })

  it('calls onDiscard and hides the notice when "Discard draft" is clicked', () => {
    const onDiscard = vi.fn()
    render(<DraftRestoredNotice onDiscard={onDiscard} />)

    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))

    expect(onDiscard).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('dismisses via the close button and reports onDismiss', () => {
    const onDismiss = vi.fn()
    render(<DraftRestoredNotice onDiscard={() => {}} onDismiss={onDismiss} />)

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('status')).toBeNull()
  })
})
