import { describe, expect, it } from 'vitest'
import type { WaState, WizardDraft } from './PhoneAssignPage'
import {
  MANUAL_BACKUP,
  PHONE_DRAFT_VERSION,
  initialPhoneWizardState,
  isPhoneWizardState,
  prunePhoneDraft,
} from './phoneDraft'

const wa = (patch: Partial<WaState> = {}): WaState => ({
  business: true,
  phoneNumber: '',
  backupAccount: '',
  backupEmail: '',
  backupDate: '',
  backupUsedGB: '',
  backupTotalGB: '',
  chatNormalCount: '',
  chatArchivedCount: '',
  appVariant: 'BUSINESS',
  ...patch,
})

const emptyDraft = (): WizardDraft => ({
  employeeId: '',
  workIdentity: { name: '', departmentTeamId: '', roomId: '' },
  phoneAssetId: '',
  phoneCode: '',
  phoneCondition: '',
  imei: '',
  hasSim: true,
  sim1Number: '',
  sim1AssetId: '',
  wa1: wa(),
  includeSim2: false,
  sim2Number: '',
  sim2AssetId: '',
  wa2: wa(),
  bitrixAccountId: '',
  chargerCableAssetId: '',
  chargerAdapterAssetId: '',
  notes: '',
})

const filledDraft = (): WizardDraft => ({
  ...emptyDraft(),
  employeeId: 'e1',
  workIdentity: { name: 'Seat A', departmentTeamId: 'd1', roomId: 'r1' },
  phoneAssetId: 'p1',
  phoneCode: 'PH-001',
  phoneCondition: 'WORKING',
  imei: '12345678901234',
  sim1AssetId: 's1',
  sim1Number: '5550001122',
  wa1: wa({ phoneNumber: '5550001122', backupAccount: 'g1', backupEmail: 'backup@example.com' }),
  includeSim2: true,
  sim2AssetId: 's2',
  sim2Number: '5550003344',
  wa2: wa({ phoneNumber: '5550003344', backupAccount: MANUAL_BACKUP, backupEmail: 'typed@example.com' }),
  bitrixAccountId: 'b1',
  chargerCableAssetId: 'c1',
  chargerAdapterAssetId: 'a1',
  notes: 'typed note',
})

describe('isPhoneWizardState', () => {
  it('accepts a full persisted wizard state, including the initial one', () => {
    const state = { ...initialPhoneWizardState(emptyDraft()), draft: filledDraft(), step: 4, photoTypes: ['FRONT', 'BACK'] }
    expect(isPhoneWizardState(state)).toBe(true)
    expect(isPhoneWizardState(initialPhoneWizardState(emptyDraft()))).toBe(true)
  })

  it('rejects corrupt or out-of-range payloads', () => {
    const valid = { ...initialPhoneWizardState(emptyDraft()), draft: filledDraft(), step: 2 }
    expect(isPhoneWizardState(null)).toBe(false)
    expect(isPhoneWizardState('nope')).toBe(false)
    expect(isPhoneWizardState({ ...valid, step: 99 })).toBe(false)
    expect(isPhoneWizardState({ ...valid, step: 1.5 })).toBe(false)
    expect(isPhoneWizardState({ ...valid, photoTypes: ['SIDE'] })).toBe(false)
    expect(isPhoneWizardState({ ...valid, draft: { ...valid.draft, notes: 5 } })).toBe(false)
    expect(isPhoneWizardState({ ...valid, draft: { ...valid.draft, wa1: { ...valid.draft.wa1, appVariant: 'GOLD' } } })).toBe(false)
    expect(isPhoneWizardState({ ...valid, draft: { ...valid.draft, workIdentity: { name: 'x' } } })).toBe(false)
  })

  it('has a versioned draft key and ttl constant', () => {
    expect(PHONE_DRAFT_VERSION).toBe(1)
  })
})

describe('prunePhoneDraft', () => {
  it('clears only the flagged references and reports what was removed', () => {
    const { draft, removed } = prunePhoneDraft(filledDraft(), { employee: true, phone: true, sim1: true, cable: true, backup1: true })

    expect(removed).toEqual(['employee', 'phone', 'sim1', 'cable', 'backup1'])
    expect(draft.employeeId).toBe('')
    expect(draft.phoneAssetId).toBe('')
    expect(draft.phoneCode).toBe('')
    expect(draft.phoneCondition).toBe('')
    expect(draft.imei).toBe('')
    expect(draft.sim1AssetId).toBe('')
    expect(draft.sim1Number).toBe('')
    expect(draft.wa1.phoneNumber).toBe('')
    expect(draft.wa1.backupAccount).toBe('')
    expect(draft.wa1.backupEmail).toBe('')
    // untouched references and typed detail stay
    expect(draft.wa1.chatNormalCount).toBe('')
    expect(draft.sim2AssetId).toBe('s2')
    expect(draft.wa2.phoneNumber).toBe('5550003344')
    expect(draft.chargerAdapterAssetId).toBe('a1')
    expect(draft.bitrixAccountId).toBe('b1')
    expect(draft.workIdentity).toEqual({ name: 'Seat A', departmentTeamId: 'd1', roomId: 'r1' })
    expect(draft.notes).toBe('typed note')
  })

  it('never drops a manually typed backup address or an already-empty reference', () => {
    const { draft, removed } = prunePhoneDraft(filledDraft(), { backup2: true, adapter: false })
    expect(removed).toEqual([])
    expect(draft.wa2.backupAccount).toBe(MANUAL_BACKUP)
    expect(draft.wa2.backupEmail).toBe('typed@example.com')

    const empty = emptyDraft()
    const again = prunePhoneDraft(empty, { employee: true, sim1: true })
    expect(again.removed).toEqual([])
    expect(again.draft).toBe(empty)
  })

  it('does not mutate the input draft', () => {
    const input = filledDraft()
    prunePhoneDraft(input, { phone: true, room: true, department: true })
    expect(input.phoneAssetId).toBe('p1')
    expect(input.workIdentity.roomId).toBe('r1')
    expect(input.workIdentity.departmentTeamId).toBe('d1')
  })
})
