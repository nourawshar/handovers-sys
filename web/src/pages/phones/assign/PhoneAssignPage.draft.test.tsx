import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import PhoneAssignPage, { emptyDraft, type WizardDraft } from './PhoneAssignPage'
import { PHONE_DRAFT_KEY, PHONE_DRAFT_VERSION, type PhoneWizardState } from './phoneDraft'

vi.mock('@/api/hooks', () => {
  const list = (items: unknown[]) => ({
    data: { items, total: items.length, page: 1, pageSize: 100 },
    isSuccess: true,
    isLoading: false,
    isError: false,
  })
  return {
    useEmployees: () => list([{ id: 'emp-1', fullName: 'Ada Lovelace' }]),
    useDepartments: () => ({ data: [{ id: 'dep-1', name: 'Cardiology' }], isSuccess: true }),
    useRooms: () => ({ data: [{ id: 'room-1', code: 'R-1' }], isSuccess: true }),
    useCategories: () => ({ data: [], isSuccess: true }),
    useAssets: () => ({ data: { items: [], total: 0, page: 1, pageSize: 100 }, isLoading: false, isError: false, isSuccess: true }),
    useAsset: (id?: string) =>
      id
        ? {
            isSuccess: true,
            isError: false,
            data: {
              asset: { id, code: 'PH-001', name: 'iPhone', status: 'AVAILABLE', condition: 'WORKING', imei: '12345678901234', phone: null, customFields: {} },
              timeline: [],
            },
          }
        : { isSuccess: false, isError: false, data: undefined },
    useAssetsByIds: (ids: string[]) =>
      ids.map((id) =>
        id === 'gone-sim'
          ? { isSuccess: true, isError: false, data: null }
          : { isSuccess: true, isError: false, data: { id, status: 'AVAILABLE' } },
      ),
    useAccounts: () => list([]),
    useCreatePhoneAssignment: () => ({
      mutate: (_payload: unknown, opts?: { onSuccess?: (a: { id: string }) => void }) => opts?.onSuccess?.({ id: 'as-1' }),
      isPending: false,
      isError: false,
      error: null,
    }),
    useCreateGenericAssignment: () => ({ mutate: vi.fn(), isPending: false, isError: false, error: null }),
  }
})

const stored = (data: PhoneWizardState) =>
  sessionStorage.setItem(PHONE_DRAFT_KEY, JSON.stringify({ v: PHONE_DRAFT_VERSION, savedAt: Date.now(), data }))

const filledDraft = (patch: Partial<WizardDraft> = {}): WizardDraft => ({
  ...emptyDraft(),
  employeeId: 'emp-1',
  workIdentity: { name: 'Seat A', departmentTeamId: 'dep-1', roomId: 'room-1' },
  ...patch,
})

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/phones/assign']}>
      <PhoneAssignPage />
    </MemoryRouter>,
  )

describe('PhoneAssignPage draft persistence wiring', () => {
  beforeEach(() => sessionStorage.clear())
  afterEach(cleanup)

  it('restores the saved step, shows the notice and the photo re-add warning, and discards cleanly', () => {
    stored({ draft: filledDraft(), step: 2, identityLocked: true, photoTypes: ['FRONT'] })
    renderPage()

    expect(screen.getByText('We restored your draft')).toBeTruthy()
    expect(screen.getByText(/Photos cannot be saved in a draft/)).toBeTruthy()
    // landed on step 3 (SIM 1 + WhatsApp), not on step 1
    expect(screen.getByText('This phone has a SIM / WhatsApp')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))

    expect(sessionStorage.getItem(PHONE_DRAFT_KEY)).toBeNull()
    expect(screen.queryByText('We restored your draft')).toBeNull()
    expect(screen.queryByText(/Photos cannot be saved in a draft/)).toBeNull()
    // back on the identity step
    expect(screen.getByDisplayValue('— select employee —')).toBeTruthy()
  })

  it('lands on whichever step the draft was saved on (accounts step)', () => {
    stored({ draft: filledDraft({ notes: 'my note' }), step: 4, identityLocked: true, photoTypes: [] })
    renderPage()

    expect(screen.getByText('We restored your draft')).toBeTruthy()
    expect(screen.getByText('Bitrix account')).toBeTruthy()
    const notes = screen.getByDisplayValue('my note') as HTMLInputElement
    expect(notes.value).toBe('my note')
  })

  it('does not show the notice on a clean visit', () => {
    renderPage()
    expect(screen.queryByText('We restored your draft')).toBeNull()
    expect(screen.getByDisplayValue('— select employee —')).toBeTruthy()
  })

  it('drops a restored asset that no longer exists and says which selection was removed', () => {
    stored({ draft: filledDraft({ sim1AssetId: 'gone-sim', sim1Number: '5550001122' }), step: 2, identityLocked: true, photoTypes: [] })
    renderPage()

    expect(screen.getByText(/no longer available and were removed: SIM 1/)).toBeTruthy()
  })

  it('clears the stored draft after a successful submit', async () => {
    stored({ draft: filledDraft(), step: 6, identityLocked: true, photoTypes: ['FRONT'] })
    renderPage()
    expect(sessionStorage.getItem(PHONE_DRAFT_KEY)).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Assign phone' }))

    await waitFor(() => expect(sessionStorage.getItem(PHONE_DRAFT_KEY)).toBeNull())
  })
})

describe('phone draft persistence key', () => {
  it('is distinct from the generic assign wizard key', () => {
    expect(PHONE_DRAFT_KEY).toBe('hvs:draft:assign-phone')
  })
})
