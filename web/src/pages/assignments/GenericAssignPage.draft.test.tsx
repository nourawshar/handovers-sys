import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import GenericAssignPage from './GenericAssignPage'
import { GENERIC_DRAFT_KEY, GENERIC_DRAFT_VERSION, type GenericWizardState } from './genericDraft'

vi.mock('@/api/hooks', () => {
  const list = (items: unknown[]) => ({
    data: { items, total: items.length, page: 1, pageSize: 100 },
    isSuccess: true,
    isLoading: false,
    isError: false,
  })
  return {
    useEmployees: () =>
      list([{ id: 'emp-1', fullName: 'Ada Lovelace', departmentTeamId: 'dep-1', roomId: 'room-1', departmentTeam: { id: 'dep-1', name: 'Cardiology' }, room: { id: 'room-1', code: 'R-1' } }]),
    useDepartments: () => ({ data: [{ id: 'dep-1', name: 'Cardiology' }], isSuccess: true }),
    useRooms: () => ({ data: [{ id: 'room-1', code: 'R-1', teamType: 'HOSPITAL' }], isSuccess: true }),
    useCategories: () => ({ data: [], isSuccess: true, isLoading: false }),
    useAssets: () => ({ data: { items: [], total: 0, page: 1, pageSize: 100 }, isLoading: false, isError: false, isSuccess: true }),
    useAsset: (id?: string) =>
      id
        ? {
            isSuccess: true,
            isError: false,
            data: {
              asset: {
                id, code: 'LAP-001', name: 'ThinkPad',
                status: id === 'gone-asset' ? 'ASSIGNED' : 'AVAILABLE',
                condition: 'WORKING', categoryId: 'cat-1', serialNumber: 'SN-1',
              },
              timeline: [],
            },
          }
        : { isSuccess: false, isError: false, data: undefined },
    useAssetsByIds: (ids: string[]) =>
      ids.map((id) =>
        id === 'gone-acc'
          ? { isSuccess: true, isError: false, data: null }
          : { isSuccess: true, isError: false, data: { id, status: 'AVAILABLE' } },
      ),
    useCreateGenericAssignment: () => ({
      mutate: (_payload: unknown, opts?: { onSuccess?: (a: { id: string }) => void }) => opts?.onSuccess?.({ id: 'as-1' }),
      isPending: false,
      isError: false,
      error: null,
    }),
  }
})

const stored = (data: GenericWizardState) =>
  sessionStorage.setItem(GENERIC_DRAFT_KEY, JSON.stringify({ v: GENERIC_DRAFT_VERSION, savedAt: Date.now(), data }))

const filledDraft = (): GenericWizardState => ({
  draft: {
    employeeId: 'emp-1',
    workIdentity: { name: '', departmentTeamId: 'dep-1', roomId: 'room-1' },
    type: 'LAPTOP',
    assetId: 'asset-1',
    assetInfo: { id: 'asset-1', code: 'LAP-001', name: 'ThinkPad', categoryId: 'cat-1', categoryName: 'Laptops', condition: 'WORKING' },
    accessories: [],
    conditionAtHandover: 'WORKING',
    expectedReturnAt: '2027-01-15',
    notes: 'for the new hire',
  },
  step: 2,
  identityLocked: true,
  photoTypes: [],
})

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/assignments/generic']}>
      <GenericAssignPage />
    </MemoryRouter>,
  )

describe('GenericAssignPage draft persistence wiring', () => {
  beforeEach(() => sessionStorage.clear())
  afterEach(cleanup)

  it('restores the saved step, every typed field, the notice and the photo re-add warning, then discards cleanly', () => {
    stored({ ...filledDraft(), step: 2, photoTypes: ['FRONT', 'CONDITION'] })
    renderPage()

    expect(screen.getByText('We restored your draft')).toBeTruthy()
    expect(screen.getByText(/Photos cannot be saved in a draft/)).toBeTruthy()
    expect(screen.getByText(/Front, Condition/)).toBeTruthy()
    // landed on the details step
    expect(screen.getByDisplayValue('for the new hire')).toBeTruthy()
    expect(screen.getByDisplayValue('2027-01-15')).toBeTruthy()
    // the photo slots are empty (files cannot be restored)
    expect(screen.getAllByText('Front photo').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))

    expect(sessionStorage.getItem(GENERIC_DRAFT_KEY)).toBeNull()
    expect(screen.queryByText('We restored your draft')).toBeNull()
    expect(screen.queryByText(/Photos cannot be saved in a draft/)).toBeNull()
    // back on the identity step
    expect(screen.getByDisplayValue('— select employee —')).toBeTruthy()
  })

  it('lands on whichever step the draft was saved on (asset step)', () => {
    stored({ ...filledDraft(), step: 1 })
    renderPage()

    expect(screen.getByText('We restored your draft')).toBeTruthy()
    expect(screen.getByText('Add accessories')).toBeTruthy()
    // selected main asset is shown from the restored brief
    expect(screen.getByText('Selected: ThinkPad')).toBeTruthy()
  })

  it('restores the work identity and room on the identity step', () => {
    stored({ ...filledDraft(), step: 0, identityLocked: false })
    renderPage()

    // unlocked identity → department and room pickers show the restored values
    expect(screen.getByDisplayValue('Cardiology')).toBeTruthy()
    expect(screen.getByDisplayValue('R-1')).toBeTruthy()
  })

  it('does not show the notice on a clean visit', () => {
    renderPage()
    expect(screen.queryByText('We restored your draft')).toBeNull()
    expect(screen.getByDisplayValue('— select employee —')).toBeTruthy()
  })

  it('drops a restored accessory that no longer exists and says which selection was removed', () => {
    stored({
      ...filledDraft(),
      step: 1,
      draft: {
        ...filledDraft().draft,
        accessories: [
          { id: 'gone-acc', code: 'ACC-9', name: 'Dock', categoryId: 'cat-9', categoryName: 'Docks', condition: 'WORKING', chosenCondition: 'WORKING' },
        ],
      },
    })
    renderPage()

    expect(screen.getByText(/no longer available and were removed: accessories/)).toBeTruthy()
  })

  it('clears the stored draft after a successful submit', async () => {
    stored({ ...filledDraft(), step: 3, photoTypes: ['BACK'] })
    renderPage()
    expect(sessionStorage.getItem(GENERIC_DRAFT_KEY)).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Assign asset' }))

    await waitFor(() => expect(sessionStorage.getItem(GENERIC_DRAFT_KEY)).toBeNull())
  })

  it('drops a restored main asset that is no longer available and names it in the note', () => {
    const base = filledDraft()
    stored({
      ...base,
      step: 1,
      draft: {
        ...base.draft,
        assetId: 'gone-asset',
        assetInfo: { ...base.draft.assetInfo!, id: 'gone-asset' },
      },
    })
    renderPage()

    expect(screen.getByText(/no longer available and were removed: asset/)).toBeTruthy()
  })

  it('starts over cleanly: start over clears storage, state and notices', () => {
    stored({ ...filledDraft(), step: 1 })
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))

    expect(sessionStorage.getItem(GENERIC_DRAFT_KEY)).toBeNull()
    expect(screen.queryByText('We restored your draft')).toBeNull()
    expect(screen.getByDisplayValue('— select employee —')).toBeTruthy()
  })
})

describe('generic draft persistence key', () => {
  it('is distinct from the phone assign wizard key', () => {
    expect(GENERIC_DRAFT_KEY).toBe('hvs:draft:assign-generic')
    expect(GENERIC_DRAFT_KEY).not.toBe('hvs:draft:assign-phone')
  })
})
