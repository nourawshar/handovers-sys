import { describe, expect, it } from 'vitest'
import {
  GENERIC_DRAFT_KEY,
  GENERIC_DRAFT_VERSION,
  GENERIC_WIZARD_LAST_STEP,
  initialGenericWizardState,
  isGenericWizardState,
  pruneGenericDraft,
} from './genericDraft'
import type { GenericDraft } from './GenericAssignPage'

const empty = (): GenericDraft => ({
  employeeId: '',
  workIdentity: { name: '', departmentTeamId: '', roomId: '' },
  type: '',
  assetId: '',
  assetInfo: null,
  accessories: [],
  conditionAtHandover: '',
  expectedReturnAt: '',
  notes: '',
})

const filled = (): GenericDraft => ({
  ...empty(),
  employeeId: 'emp-1',
  workIdentity: { name: 'Seat A', departmentTeamId: 'dep-1', roomId: 'room-1' },
  type: 'LAPTOP',
  assetId: 'asset-1',
  assetInfo: { id: 'asset-1', code: 'LAP-001', name: 'ThinkPad', categoryId: 'cat-1', categoryName: 'Laptops', condition: 'WORKING' },
  accessories: [
    { id: 'acc-1', code: 'ACC-1', name: 'Dock', categoryId: 'cat-2', categoryName: 'Docks', condition: 'WORKING', chosenCondition: 'WORKING' },
    { id: 'acc-2', code: 'ACC-2', name: 'Mouse', categoryId: 'cat-3', categoryName: 'Mice', condition: 'WORKING', chosenCondition: 'WORKING' },
  ],
  conditionAtHandover: 'WORKING',
  expectedReturnAt: '2027-01-15',
  notes: 'note',
})

const state = (patch: Partial<ReturnType<typeof initialGenericWizardState>> = {}) => ({
  ...initialGenericWizardState(filled()),
  ...patch,
})

describe('generic draft shape guard', () => {
  it('accepts a well-formed restored state', () => {
    expect(isGenericWizardState(state())).toBe(true)
    expect(isGenericWizardState(state({ draft: empty() }))).toBe(true)
  })

  it('rejects a step outside the wizard', () => {
    expect(isGenericWizardState(state({ step: -1 }))).toBe(false)
    expect(isGenericWizardState(state({ step: GENERIC_WIZARD_LAST_STEP + 1 }))).toBe(false)
    expect(isGenericWizardState(state({ step: 1.5 }))).toBe(false)
  })

  it('rejects an unknown asset type or malformed draft', () => {
    expect(isGenericWizardState(state({ draft: { ...filled(), type: 'PHONE' as never } }))).toBe(false)
    expect(isGenericWizardState({ ...state(), draft: { ...filled(), notes: 3 } })).toBe(false)
    expect(isGenericWizardState({ ...state(), draft: { ...filled(), workIdentity: null } })).toBe(false)
    const badAccessory = { ...filled(), accessories: [{ ...filled().accessories[0], chosenCondition: undefined }] }
    expect(isGenericWizardState(state({ draft: badAccessory as never }))).toBe(false)
    expect(isGenericWizardState(null)).toBe(false)
    expect(isGenericWizardState('nope')).toBe(false)
  })

  it('rejects unknown photo slot types and non-boolean lock', () => {
    expect(isGenericWizardState(state({ photoTypes: ['SIDE' as never] }))).toBe(false)
    expect(isGenericWizardState({ ...state(), identityLocked: 'yes' })).toBe(false)
  })
})

describe('pruneGenericDraft', () => {
  it('clears every invalid reference and reports what was removed', () => {
    const { draft, removed } = pruneGenericDraft(filled(), {
      employee: true, department: true, room: true, asset: true, accessoryIds: ['acc-2'],
    })
    expect(removed).toEqual(['employee', 'department', 'room', 'asset', 'accessories'])
    expect(draft.employeeId).toBe('')
    expect(draft.workIdentity).toEqual({ name: 'Seat A', departmentTeamId: '', roomId: '' })
    expect(draft.assetId).toBe('')
    expect(draft.assetInfo).toBeNull()
    expect(draft.accessories.map((a) => a.id)).toEqual(['acc-1'])
  })

  it('is a no-op when the references are already empty', () => {
    const base = empty()
    const { draft, removed } = pruneGenericDraft(base, { employee: true, department: true, room: true, asset: true, accessoryIds: ['x'] })
    expect(removed).toEqual([])
    expect(draft).toBe(base)
  })
})

describe('generic draft constants', () => {
  it('uses a key distinct from the phone wizard and a versioned envelope', () => {
    expect(GENERIC_DRAFT_KEY).toBe('hvs:draft:assign-generic')
    expect(GENERIC_DRAFT_KEY).not.toBe('hvs:draft:assign-phone')
    expect(GENERIC_DRAFT_VERSION).toBe(1)
  })
})
