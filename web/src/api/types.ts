// Domain types. Field names follow README §5 (data model) until docs/API_CONTRACT.md exists.
// Any divergence is isolated in src/api/normalize.ts so the contract can be reconciled in one place.

export type Role = 'ADMIN' | 'MANAGER' | 'TEAM_LEADER' | 'CALL_CENTER_MANAGER' | 'IT_HELPDESK'

export const CONDITIONS = ['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED'] as const
export type Condition = (typeof CONDITIONS)[number]

export const ASSET_STATUSES = ['AVAILABLE', 'ASSIGNED', 'RETURNED', 'DISPOSED', 'IN_REPAIR'] as const
export type AssetStatus = (typeof ASSET_STATUSES)[number]

export type FieldType = 'string' | 'number' | 'date' | 'boolean' | 'select' | 'textarea'

export interface RoomRef {
  id: string
  code: string
}

export interface User {
  id: string
  username: string
  fullName: string
  role: Role
  roomId: string | null
  room?: RoomRef | null
  isActive?: boolean
  lastLoginAt?: string | null
  createdAt?: string
}

/**
 * Write payload for POST /users and PATCH /users/:id (BE-17). `username` + `password` are create-only
 * (the server's PATCH body is strict and accepts only fullName/role/roomId/scope/isActive); `roomId` is
 * required when role is TEAM_LEADER; password min length 10.
 */
export interface UserSavePayload {
  username?: string
  password?: string
  fullName: string
  role: Role
  roomId?: string | null
  isActive?: boolean
}

/** One row of the audit trail (GET /audit-logs, contract §8 extension). */
export interface AuditLogEntry {
  id: string
  actor: { id: string; fullName: string; username: string } | null
  action: string
  targetType: string | null
  targetId: string | null
  meta: Record<string, unknown> | null
  ip: string | null
  createdAt: string
}

export interface Category {
  id: string
  name: string
  parentId: string | null
  kind: 'physical' | 'digital' | 'account' | string
  isActive: boolean
  codePrefix?: string
  fields?: CategoryField[]
}

export interface SelectOption {
  value: string
  label: string
}

export interface CategoryField {
  id: string
  categoryId: string
  key: string
  label: string
  type: FieldType
  options: SelectOption[]
  required: boolean
  isSearchable: boolean
  isIdentifier: boolean
  sortOrder: number
}

export interface Photo {
  id: string
  type: 'FRONT' | 'BACK' | 'CONDITION' | 'GENERAL' | string
  url: string
  fileName: string
  createdAt?: string
  /** Phase 8: assignment photos only. */
  context?: 'HANDOVER' | 'RETURN' | string
  assetId?: string | null
}

export interface PhoneInfo {
  imei: string | null
  make: string | null
  model: string | null
  color: string | null
  storage: string | null
  appBinary: string | null
  carrier: string | null
}

export interface Asset {
  id: string
  code: string
  name: string
  categoryId: string
  category?: { id: string; name: string } | null
  serialNumber: string | null
  imei: string | null
  /** PhoneDetail (only for phone assets). Server field name is `phone` on write, `phoneDetail` on read. */
  phone: PhoneInfo | null
  qty: number
  condition: Condition
  status: AssetStatus
  roomId: string | null
  room?: RoomRef | null
  currentHolderEmployeeId: string | null
  currentHolder?: { id: string; fullName: string } | null
  notes: string | null
  customFields: Record<string, unknown>
  /** Field definitions embedded in GET /assets/:id (detail only). */
  fieldDefinitions?: CategoryField[]
  photos: Photo[]
  /** Phase 8: per-assignment photos of this asset (detail only), newest first. */
  photoHistory?: PhotoHistoryEntry[]
  lastConditionCheck?: LastConditionCheck | null
  createdAt?: string
  updatedAt?: string
}

export interface PhotoHistoryEntry {
  assignmentId: string
  assignmentCode: string
  status: string
  employeeName: string
  assignedAt: string | null
  returnedAt: string | null
  role: string
  handover: Photo[]
  return: Photo[]
}

export interface LastConditionCheck {
  condition: Condition
  at: string | null
  source: 'created' | 'delivery' | 'return' | 'manual' | string
  assignmentCode: string | null
}

export interface TimelineEntry {
  id: string
  eventType: string
  assignmentId?: string | null
  employee?: { id: string; fullName: string } | null
  workIdentity?: { id: string; name: string } | null
  createdBy?: { id: string; fullName: string } | null
  snapshot: Record<string, unknown> | null
  createdAt: string
}

export interface Account {
  id: string
  kind: 'GMAIL' | 'WHATSAPP' | 'BITRIX' | 'OTHER' | string
  subcategory: string | null
  identifier: string
  email: string | null
  /** Server returns a mask (or nothing); we never receive the real password in list responses. */
  passwordMasked: string
  /**
   * Phase 27 — whether a password/PIN is really stored. A WHATSAPP account signs in by SMS, so it may have none; the
   * list, the single GET and both writes answer this, and the password column shows "—" when it is false.
   */
  hasPassword?: boolean
  isWhatsAppBackup: boolean
  isActive: boolean
  currentAssignmentId: string | null
  /**
   * Phase 21 / FE-21A — who holds this login right now (BE-21A adds it to the list and detail rows).
   * `null` = free. No password material travels with it.
   */
  currentAssignment?: AccountAssignmentInfo | null
  notes: string | null
  createdAt?: string | null
}

/**
 * Phase 21 / FE-21A — the holder of an account (BE-21A's `currentAssignment`). `assignmentCode` links to
 * `/assignments/:id`, `employee.fullName` is the name shown under the Assigned badge, `assignedAt` is when
 * the handover started. `employee` can be null on a row the server could not resolve.
 */
export interface AccountAssignmentInfo {
  id: string
  assignmentCode: string
  status: string
  assignedAt: string | null
  employee: { id: string; fullName: string } | null
}

/**
 * Phase 21 / FE-21A — one account a bulk action left alone. `identifier` is null when the id no longer
 * exists (the server has no row to name). `reason` is the API's own sentence (`not found` / `unchanged` /
 * `not an email account` / `assigned to <name> — return the handover first` / …); the page translates the
 * known ones and shows anything else exactly as sent.
 */
export interface AccountBulkSkipped {
  id: string
  identifier: string | null
  reason: string
}

/** Answer of `POST /accounts/bulk/active` and `/bulk/backup`: the identifiers that changed, plus the rows skipped. */
export interface AccountBulkUpdateResult {
  updated: string[]
  skipped: AccountBulkSkipped[]
}

/** Answer of `POST /accounts/bulk/delete`: the identifiers that were removed, plus the rows the server refused. */
export interface AccountBulkDeleteResult {
  deleted: string[]
  skipped: AccountBulkSkipped[]
}

/** Write payload for POST /accounts and PATCH /accounts/:id (FE-10). `password` is required on
 * create for GMAIL/WHATSAPP/BITRIX (server enforces, contract §6.2); on edit it is optional and
 * sent only to rotate. `isActive` is edit-only (create defaults to true server-side). */
export interface AccountSavePayload {
  kind: 'GMAIL' | 'WHATSAPP' | 'BITRIX' | 'OTHER'
  subcategory?: string | null
  identifier: string
  email?: string | null
  password?: string
  isWhatsAppBackup?: boolean
  isActive?: boolean
  assetId?: string | null
  notes?: string | null
}

export interface Employee {
  id: string
  fullName: string
  departmentTeamId: string | null
  departmentTeam?: { id: string; name: string } | null
  roomId: string | null
  room?: RoomRef | null
  phoneContact: string | null
  internalEmail: string | null
  status: 'ACTIVE' | 'LEFT' | 'ON_LEAVE' | string
  notes: string | null
  createdAt?: string
}

export const EMPLOYEE_STATUSES = ['ACTIVE', 'LEFT', 'ON_LEAVE'] as const
export type EmployeeStatus = (typeof EMPLOYEE_STATUSES)[number]

/** A single device assignment a person has been part of (from GET /employees/:id → `history`). */
export interface EmployeeHistoryEntry {
  assignmentId: string
  assignmentCode: string
  assetCode: string
  assetName: string
  workIdentityName: string | null
  status: string
  assignedAt: string | null
  returnedAt: string | null
}

export interface Room {
  id: string
  code: string
  teamType?: string
  managerEmployeeId?: string | null
  manager?: { id: string; fullName: string } | null
  employeeCount?: number
  workIdentityCount?: number
}

export interface WorkIdentity {
  id: string
  name: string
  roomId: string | null
  room?: RoomRef | null
  departmentTeam?: { id: string; name: string } | null
  isActive: boolean
  notes: string | null
}

export interface Assignment {
  id: string
  assignmentCode: string
  type: string
  status: string
  employee?: { id: string; fullName: string; department?: { id: string; name: string } | null; room?: { id: string; code: string } | null } | null
  workIdentity?: { id: string; name: string } | null
  asset?: { id: string; code: string; name: string; phone?: { make: string | null; model: string | null } | null } | null
  assignedAt?: string | null
  expectedReturnAt?: string | null
  returnedAt?: string | null
  /** Total items in the assignment (primary + accessories) when the list endpoint provides it. */
  itemCount?: number | null
  /** Phase 9: non-null once the assignment was returned (list rows). */
  returnRecord?: ReturnRecordSummary | null
}

/** Phase 16 FE-16A — one row `POST /assignments/bulk/return` refused. `reason` is the server's own word
 *  (`not active` / `forbidden` / `not found`) or the sentence of the failure; the dialog translates the three
 *  known ones and shows anything else as sent. */
export interface BulkReturnSkipped {
  id: string
  code: string | null
  reason: string
}

/** Answer of `POST /assignments/bulk/return`: the assignment codes that were closed, and the rows that were not. */
export interface BulkReturnResult {
  returned: string[]
  skipped: BulkReturnSkipped[]
}

/**
 * Phase 17 FE-17A — one employee a bulk action left alone. `fullName` is null when the id no longer
 * exists (the server has no name to give). `reason` is the API's own sentence
 * (`not found` / `unchanged` / `holds active handovers — return them first` / …); the dialog translates the
 * known ones and shows anything else exactly as sent.
 */
export interface BulkEmployeeSkipped {
  id: string
  fullName: string | null
  reason: string
}

/** Answer of `POST /employees/bulk/status`: the full names that now carry the new status, plus the rows that did not change. */
export interface BulkEmployeeStatusResult {
  updated: string[]
  skipped: BulkEmployeeSkipped[]
}

/** Answer of `POST /employees/bulk/delete`: the full names that were removed, plus the rows the server refused. */
export interface BulkEmployeeDeleteResult {
  deleted: string[]
  skipped: BulkEmployeeSkipped[]
}

export interface Department {
  id: string
  name: string
  type?: string
  parentId?: string | null
  sortOrder?: number
  parent?: { id: string; name: string } | null
  employeeCount?: number
  workIdentityCount?: number
  childCount?: number
}

/** POST /asset-categories and PATCH /asset-categories/:id. */
export interface CategorySavePayload {
  name?: string
  parentId?: string | null
  kind?: 'physical' | 'digital' | 'account'
  codePrefix?: string
  isActive?: boolean
}

/** POST /asset-categories/:id/fields (all) and PATCH /asset-categories/fields/:fieldId (no key/type). */
export interface CategoryFieldSavePayload {
  key?: string
  label?: string
  type?: FieldType
  options?: string[] | null
  required?: boolean
  isSearchable?: boolean
  isIdentifier?: boolean
  sortOrder?: number
}

/** Write payload for POST /departments and PATCH /departments/:id (BE-9). */
export interface DepartmentSavePayload {
  name: string
  type: 'CALLCENTER' | 'HOSPITAL'
  parentId?: string | null
  sortOrder?: number
}

/** On-the-fly work identity (CHANGE 4). Sent to POST /assignments/phone + /assignments/generic to upsert the seat. */
export interface WorkIdentityInput {
  name: string
  departmentTeamId?: string | null
  roomId?: string | null
}

/* ---------- Phone assignment (contract §7.2, §7.6, README §3.2) ---------- */

export const WA_VARIANTS = ['BUSINESS', 'NORMAL'] as const
export type WaVariant = (typeof WA_VARIANTS)[number]

/** `PhoneAssignmentDetail` — the phone-specific fields on an assignment (§7.2). */
export interface PhoneAssignmentDetail {
  sim1Number: string | null
  sim1AssetId?: string | null
  condition?: string | null
  wa1Business: boolean
  wa1PhoneNumber: string | null
  wa1BackupEmail: string | null
  wa1BackupDate: string | null
  wa1BackupUsedGB: number | null
  wa1BackupTotalGB: number | null
  wa1ChatNormalCount: number | null
  wa1ChatArchivedCount: number | null
  wa1AppVariant: WaVariant | null

  sim2Number: string | null
  sim2AssetId?: string | null
  wa2Business: boolean
  wa2PhoneNumber: string | null
  wa2BackupEmail: string | null
  wa2BackupDate: string | null
  wa2BackupUsedGB: number | null
  wa2BackupTotalGB: number | null
  wa2ChatNormalCount: number | null
  wa2ChatArchivedCount: number | null
  wa2AppVariant: WaVariant | null

  bitrixAccountId: string | null
  chargerCableAssetId: string | null
  chargerAdapterAssetId: string | null
  /** Hydrated relations (BE-16). Absent on older backends → receipt falls back to the raw ids above. */
  bitrixAccount?: { id: string; identifier: string | null; email: string | null } | null
  chargerCableAsset?: { id: string; code: string; name: string } | null
  chargerAdapterAsset?: { id: string; code: string; name: string } | null
  /**
   * Phase 27 / FE-27 — the Account row a WhatsApp backup Gmail is linked to (BE-27 binds the row and mirrors
   * its address into wa1/wa2BackupEmail). `null` on a text-only handover and on a backend older than BE-27.
   */
  wa1BackupAccount?: BackupAccountRef | null
  wa2BackupAccount?: BackupAccountRef | null
  notes?: string | null
}

/** Phase 27 — the `{id, identifier, email}` shape the detail / return payloads carry for a linked backup Gmail. */
export interface BackupAccountRef {
  id: string
  identifier: string | null
  email: string | null
}

export interface AssignmentItem {
  id: string
  role: string
  conditionAtHandover?: string | null
  returnCondition?: string | null
  isActive?: boolean
  asset?: AssignmentItemAsset | null
}

/** Phase 8: enriched asset inside an assignment item. `photos` is the asset gallery — never print it on receipts. */
export interface AssignmentItemAsset {
  id: string
  code: string
  name: string
  serialNumber?: string | null
  qty?: number | null
  notes?: string | null
  category?: { id: string; name: string } | null
  room?: { id: string; code: string } | null
  phone?: { imei: string | null; make: string | null; model: string | null; color: string | null; storage: string | null } | null
  customFields?: { key: string; label: string; type: string; value: unknown }[]
  photos?: { id: string; type: string; url: string }[]
}

/** Full assignment detail incl. items + phone detail + photos (§7.2). */
export interface AssignmentDetail extends Assignment {
  notes?: string | null
  items: AssignmentItem[]
  phoneDetail: PhoneAssignmentDetail | null
  photos: Photo[]
  timelineEntries?: TimelineEntry[]
}

/** Request body for the core wizard submit, `POST /assignments/phone` (§7.6). */
export interface PhoneAssignmentPayload {
  employeeId: string
  workIdentityId?: string | null
  phoneAssetId: string
  imei: string | null
  sim1Number?: string | null
  sim1AssetId?: string | null
  wa1Business: boolean
  wa1PhoneNumber?: string | null
  wa1BackupEmail?: string | null
  /** Phase 27 / FE-27 — the Account row the backup Gmail comes from; the server mirrors its address. */
  wa1BackupAccountId?: string | null
  wa1BackupDate?: string | null // "YYYY-MM-DD"
  wa1BackupUsedGB?: number | null
  wa1BackupTotalGB?: number | null
  wa1ChatNormalCount?: number | null
  wa1ChatArchivedCount?: number | null
  wa1AppVariant?: WaVariant | null
  sim2Number?: string | null
  sim2AssetId?: string | null
  wa2Business?: boolean | null
  wa2PhoneNumber?: string | null
  wa2BackupEmail?: string | null
  /** Phase 27 / FE-27 — the Account row the secondary backup Gmail comes from. */
  wa2BackupAccountId?: string | null
  wa2BackupDate?: string | null
  wa2BackupUsedGB?: number | null
  wa2BackupTotalGB?: number | null
  wa2ChatNormalCount?: number | null
  wa2ChatArchivedCount?: number | null
  wa2AppVariant?: WaVariant | null
  bitrixAccountId?: string | null
  chargerCableAssetId?: string | null
  chargerAdapterAssetId?: string | null
  /** Phase 8: condition of the phone itself at handover (written back to the asset when it differs). */
  phoneCondition?: string
  expectedReturnAt?: string | null
  notes?: string | null
  /** On-the-fly work identity (CHANGE 4) — a manually typed name + department (+ room for call-centers). */
  workIdentity?: WorkIdentityInput
}

/** Request body for `POST /assignments/generic` — any non-phone asset (CHANGE 1, BE-5). */
export interface GenericAssignmentPayload {
  type: string
  employeeId: string
  workIdentityId?: string | null
  workIdentity?: WorkIdentityInput
  assetId: string
  /** Optional bundled accessories (monitor/mouse/keyboard/headphone…) — created as BUNDLED items (BE-18). */
  accessoryAssetIds?: string[]
  /** Phase 8: per-accessory condition (absent = that asset's current condition). */
  accessoryConditions?: { assetId: string; condition: string }[]
  /** Optional since Phase 8 — absent = the primary asset's current condition. */
  conditionAtHandover?: string
  expectedReturnAt?: string | null
  notes?: string | null
}

/* ---------- Return / handback (contract §8) ---------- */

/** Pre-filled out-state for the two-column comparison (§8.1). */
export interface ReturnOutState {
  employeeFullName: string
  workIdentityName: string
  assetCode: string
  assetName: string
  condition: Condition | string
  wa1ChatNormalCount: number | null
  wa1ChatArchivedCount: number | null
  wa1BackupDate: string | null
  wa1BackupUsedGB: number | null
  wa1BackupTotalGB: number | null
  wa1BackupEmail?: string | null
  wa2ChatNormalCount: number | null
  wa2ChatArchivedCount: number | null
  wa2BackupDate: string | null
  wa2BackupUsedGB: number | null
  wa2BackupTotalGB: number | null
  wa2BackupEmail?: string | null
  sim1Number: string | null
  sim2Number: string | null
  bitrixAccountId: string | null
  chargerCableAssetId: string | null
  chargerAdapterAssetId: string | null
  /** Readable dropdown options for the id fields (BE-1). Absent on older backends. */
  options?: {
    bitrixAccounts: SelectOption[]
    chargerCables: SelectOption[]
    chargerAdapters: SelectOption[]
  }
}

export interface ReturnForm {
  assignmentId: string
  assignmentCode: string
  out: ReturnOutState
  /** Photos taken at handover (BE-1) — shown old-vs-new against return photos. */
  handoverPhotos?: Photo[]
  /** Whether the handover carried a second SIM / second WhatsApp. Drives the form's second-line blocks —
   *  derived from the assignment, never from counts that are usually empty until the phone comes back. */
  secondLine?: { sim2: boolean; whatsapp2: boolean }
}

/** Return-state submit body (§8.2). Omitted keys = unchanged (copied from out). */
export interface ReturnPayload {
  returnCondition: string
  returnNotes?: string | null
  return: {
    wa1ChatNormalCount?: number | null
    wa1ChatArchivedCount?: number | null
    wa1BackupDate?: string | null
    wa1BackupUsedGB?: number | null
    wa1BackupTotalGB?: number | null
    wa1BackupEmail?: string | null
    wa2ChatNormalCount?: number | null
    wa2ChatArchivedCount?: number | null
    wa2BackupDate?: string | null
    wa2BackupUsedGB?: number | null
    wa2BackupTotalGB?: number | null
    wa2BackupEmail?: string | null
    sim1Number?: string | null
    sim2Number?: string | null
    bitrixAccountId?: string | null
    chargerCableAssetId?: string | null
    chargerAdapterAssetId?: string | null
    newPhotos?: string[]
  }
}

export const SEVERITIES = ['INFO', 'WARNING', 'CRITICAL'] as const
export type Severity = (typeof SEVERITIES)[number]

export interface ComparisonField {
  fieldKey: string
  label: string
  valueAtHandover: unknown
  valueAtReturn: unknown
  isDiscrepancy: boolean
  severity: Severity
}

export interface ReturnResult {
  assignmentId: string
  assignmentCode: string
  status: string
  returnedAt?: string | null
  hasDiscrepancies: boolean
  discrepancies?: ComparisonField[]
  comparison: ComparisonField[]
  /** Old (handover) vs new (return) image sets (BE-1) — `{handover, return}`. */
  photos?: { handover?: Photo[]; return?: Photo[] }
  /** What the return did to each returned asset's own condition (primary first). */
  assetConditions?: AssetConditionChange[]
  /** Phase 9: required items that did not come back (POST return response). */
  unreturnedItems?: ReturnSubmitUnreturned[]
}

/* ---------- Phase 9: return record, unreturned items ---------- */

export interface ReturnRecordSummary { returnedAt: string | null; hasDiscrepancies: boolean; unreturnedOpen: number }

/** Entry of `unreturnedItems` in the POST /assignments/:id/return response. */
export interface ReturnSubmitUnreturned { kind: string; code: string; name: string }

export interface UnreturnedResolution {
  kind: 'RETURNED' | 'LOST' | string
  at: string | null
  by: { id: string; fullName: string } | null
  notes: string | null
  condition: string | null
}

export interface UnreturnedEntry {
  kind: 'ASSET' | 'ACCOUNT' | string
  assetId: string | null
  accountId: string | null
  code: string
  name: string
  role: string
  status: 'OPEN' | 'RESOLVED' | string
  resolution: UnreturnedResolution | null
}

export interface ReturnRecordItem {
  assetId: string
  code: string
  name: string
  role: string
  serialNumber: string | null
  conditionAtHandover: string | null
  returnCondition: string | null
  returned: boolean
}

export interface ReturnRecord {
  id: string
  assignmentId: string
  assignmentCode: string
  returnedAt: string | null
  returnedBy: { id: string; fullName: string } | null
  returnCondition: string | null
  returnNotes: string | null
  employee: { id: string; fullName: string; department: { id: string; name: string } | null; room: { id: string; code: string } | null } | null
  workIdentity: { id: string; name: string } | null
  items: ReturnRecordItem[]
  comparison: ComparisonField[]
  hasDiscrepancies: boolean
  unreturned: UnreturnedEntry[]
  photos: { handover: Photo[]; return: Photo[] }
}

export interface ResolveUnreturnedPayload {
  assetId?: string
  accountId?: string
  resolution: 'RETURNED' | 'LOST'
  condition?: string
  notes?: string
}

export interface AssetConditionChange {
  assetId: string
  code: string
  name: string
  role: string
  from: string | null
  to: string | null
  changed: boolean
  status?: string | null
}

export interface ListResult<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

/* ---------- Reports (contract §10) ---------- */

export const REPORT_SLUGS = [
  'who-has-what',
  'condition',
  'backup-staleness',
  'outstanding-assignments',
  'room-composition',
] as const
export type ReportSlug = (typeof REPORT_SLUGS)[number]

/** §10.1 — current holder + device for a scope. */
export interface WhoHasWhatRow {
  employeeFullName: string
  workIdentityName: string
  roomCode: string
  assetCode: string
  assetName: string
  categoryName: string
  assignmentCode: string
  assignedAt: string | null
  expectedReturnAt: string | null
}

/** §10.2 — asset condition distribution per category. */
export interface ConditionRow {
  categoryName: string
  condition: string
  count: number
}

/** §10.3 — phones whose last WhatsApp backup is stale. */
export interface BackupStalenessRow {
  assetCode: string
  assetName: string
  wa1PhoneNumber: string | null
  wa1BackupDate: string | null
  wa1BackupUsedGB: number | null
  daysSinceBackup: number
  employeeFullName: string
  workIdentityName: string
}

/** §10.4 — open assignments past expected return. */
export interface OutstandingAssignmentRow {
  assignmentCode: string
  type: string
  status: string
  employeeFullName: string
  assetCode: string
  assignedAt: string | null
  expectedReturnAt: string | null
  daysOverdue: number
}

/** §10.5 — employees + work identities per room. */
export interface RoomCompositionRow {
  roomCode: string
  managerFullName: string
  employeeFullName: string
  workIdentityName: string
  assignedAssetCodes: string[]
}

export type ReportRow =
  | WhoHasWhatRow
  | ConditionRow
  | BackupStalenessRow
  | OutstandingAssignmentRow
  | RoomCompositionRow

/** Query filters accepted by the report endpoints (contract §10). */
export interface ReportFilters {
  scope?: string
  roomId?: string
  departmentTeamId?: string
  categoryId?: string
  status?: string
  days?: number
  page?: number
  pageSize?: number
}

export type ExportFormat = 'csv' | 'xlsx'

/* ---------- Phase 9: asset "Condition over handovers" (GET /assets/:id/handover-history) ---------- */
export type HandoverChange = 'same' | 'worse' | 'better' | 'unknown'

export interface HandoverHistoryRow {
  assignmentId: string
  assignmentCode: string
  status: string
  role: string
  employee: { id: string; fullName: string } | null
  assignedAt: string | null
  returnedAt: string | null
  conditionAtHandover: string | null
  returnCondition: string | null
  change: HandoverChange
  returnNotes: string | null
  discrepancyCount: number
  unreturnedOpen: boolean
  photoCount: number
}

export interface HandoverHistory {
  asset: { id: string; code: string; name: string; condition: string } | null
  current: LastConditionCheck | null
  rows: HandoverHistoryRow[]
}

/* ---------- Phase 12: label designer (GET/PUT /settings/label, GET /settings/label/fields) ---------- */

/** Paper presets the designer offers; `custom` means the numbers were typed by hand. */
export type LabelPaperPreset = '50x25' | '70x40' | '38x21.5' | '50x30' | 'custom'

export interface LabelPaper {
  preset: LabelPaperPreset
  widthMm: number
  heightMm: number
  columns: number
  /** Space between stickers, both directions. */
  gapMm: number
  /** Page margin (A4: 210 × 297 mm). */
  marginMm: number
}

export interface LabelQr {
  sizeMm: number
  /** Repeat the code in tiny type right under the QR (scratched-sticker fallback). */
  codeUnderQr: boolean
}

export interface LabelFieldToggles {
  name: boolean
  serialNumber: boolean
  imei: boolean
  /** Custom category columns, e.g. `['brand','model','storage']`. `[]` = none. */
  customKeys: string[]
}

/** The whole saved design — exactly the body of GET/PUT `/settings/label`. */
export interface LabelSettings {
  paper: LabelPaper
  qr: LabelQr
  fields: LabelFieldToggles
}

/** One row of GET `/settings/label/fields` — a custom column and the categories that define it. */
export interface LabelFieldOption {
  key: string
  label: string
  type: string
  categories: string[]
}

/* ---------- Phase 14: encrypted backup + restore (POST /backup/export|preview|apply) ---------- */

/**
 * What an export includes. `all` never travels with id lists (the server rejects the mix), so the
 * page sends exactly one of the three shapes.
 */
export interface BackupScope {
  all?: true
  roomIds?: string[]
  departmentIds?: string[]
}

/** Body of `POST /backup/export` — the answer is the `.hvsbackup` file itself, not JSON. */
export interface BackupExportPayload {
  passphrase: string
  includePhotos: boolean
  includePasswords: boolean
  scope: BackupScope
}

/** The proposed action per record, as the server computes it against the current database. */
export type BackupAction = 'create' | 'update' | 'conflict'

/** The verb the owner picks per record. `new` = keep the existing one and add a second copy. */
export type BackupDecisionVerb = 'skip' | 'update' | 'new'

/** `{ "<entity>": { "<file record id>": "<verb>" } }` — the `decisions` form field of `/backup/apply`. */
export type BackupDecisions = Record<string, Record<string, BackupDecisionVerb>>

/** One preview row. `label` is already human (`PHN-000005 · Samsung Galaxy A12`). */
export interface BackupPreviewRow {
  id: string
  label: string
  naturalKey: string
  action: BackupAction
  reason: string
}

export interface BackupTypeCounts {
  create: number
  update: number
  conflict: number
  total: number
}

/** The manifest of the file being previewed (what was exported, when, with which options). */
export interface BackupManifest {
  format: number
  app: string
  exportedAt: string | null
  scope: unknown
  includesPhotos: boolean
  includesPasswords: boolean
  counts: Record<string, number>
}

export interface BackupPreview {
  manifest: BackupManifest
  /** One list per entity type, in restore (dependency) order. */
  entities: Record<string, BackupPreviewRow[]>
  /** One entry per entity type plus the `totals` row. */
  summary: Record<string, BackupTypeCounts> & { totals: BackupTypeCounts }
}

export interface BackupApplyError {
  entity: string
  id: string
  label?: string
  message: string
}

/** Answer of `POST /backup/apply`. `counts` is per entity type. */
export interface BackupApplyResult {
  created: number
  updated: number
  skipped: number
  errors: BackupApplyError[]
  warnings: string[]
  counts: Record<string, { created: number; updated: number; skipped: number }>
  manifest?: { exportedAt: string | null; scope: unknown; includesPhotos: boolean }
}

/* ---------- Phase 14 FE-X: Excel import (assets / employees) ---------- */

/**
 * The three record sheets the Excel importer reads (Phase 27 adds `accounts`). `assets` and `employees` are the
 * server's ADMIN-only import; `accounts` is ADMIN / MANAGER.
 */
export type ImportType = 'assets' | 'employees' | 'accounts'

/**
 * The headers the server recognised in row 1, and the ones it did not. Phase 24 §1: an unknown header comes
 * back as `{ header, suggestion }` — `suggestion` is the nearest known header of that sheet (`Note` → `Notes`)
 * or `null` when the column matched nothing and is simply ignored (`Rate`, `Price`).
 */
export interface ImportUnknownColumn {
  header: string
  suggestion: string | null
}

export interface ImportColumnReport {
  matched: string[]
  unknown: ImportUnknownColumn[]
}

/**
 * One problem in one row: `column` is the header text exactly as it appears in the sheet.
 * Phase 24: a message the server can translate carries its `key`/`params` (rendered by `errorText`),
 * while a message it composed itself (a phone column with no IMEI) only has `message`.
 */
export interface ImportRowError {
  column: string
  message: string
  key?: string
  params?: Record<string, unknown>
}

/**
 * Phase 24 §4 — a sheet value the row cannot store but which never blocks it (a phone column with no IMEI,
 * a row with no serial/IMEI a second import would duplicate). `column` is the header text when the warning
 * belongs to a column, `null` when it is about the row as a whole (`importRowNoKey`, `importNameAmbiguous`).
 * `key`/`params` are the server's translatable identity; `message` is its English sentence, the fallback
 * when the locale catalogue has no such key yet.
 */
export interface ImportRowWarning {
  column: string | null
  message: string
  key?: string
  params?: Record<string, unknown>
}

/**
 * Phase 24 §2 — what the apply would do with one row: `create` (nothing matched), `update` (matched an existing
 * asset), `error` (an invalid cell), `skipped` (the row repeats a code/serial/IMEI an earlier row already claimed).
 */
export type ImportRowAction = 'create' | 'update' | 'error' | 'skipped'

/** The stored asset an `update` row matched, as the preview shows it. */
export interface ImportMatchedAsset {
  id: string
  code: string
  name: string
  status: string
  condition: string | null
}

/**
 * Phase 27 — the stored account an `accounts` update row matched (`kind` + `identifier`, the table's unique key).
 * Deliberately carries NO password: the API never returns it, and the preview has no column for one.
 */
export interface ImportMatchedAccount {
  id: string
  kind: string
  identifier: string
  email: string | null
  subcategory: string | null
  isWhatsAppBackup: boolean
  isActive: boolean
}

/**
 * One preview row. `values` holds the parsed record (assets: name/serialNumber/imei/condition/quantity/
 * room/notes + `customFields` keyed by field key; employees: fullName/department/room/phoneContact/
 * internalEmail/status/notes; accounts: kind/identifier/email/subcategory/isWhatsAppBackup/isActive/notes —
 * NEVER a password, the API does not return one) — only the fields that passed validation are present.
 */
export interface ImportPreviewRow {
  row: number
  action: ImportRowAction
  values: Record<string, unknown>
  errors: ImportRowError[]
  /** Phase 24 §4: sheet values this row cannot store, and what a second import will do with it. Never blocks it. */
  warnings?: ImportRowWarning[]
  /** Phase 24 §4: no Code, no serial and no IMEI — nothing a later import could match this row by. */
  noKey?: true
  /** `skipped` only: the server's sentence naming the earlier row of the same file. */
  reason?: string
  /** `update` only: the asset this row matched, how, which cells change, and whether it comes out of the archive. */
  asset?: ImportMatchedAsset
  /** Phase 27 — `update` only on an accounts row: the stored account it matched (no password). */
  account?: ImportMatchedAccount
  /** `name` is the opt-in Phase 24 §4 pass: one asset of the category with the same name AND room. */
  matchedBy?: 'code' | 'serialNumber' | 'imei' | 'name' | 'kind+identifier'
  restore?: boolean
  /** The names of the cells this row would change — `password` is only ever a NAME here, never a value. */
  fields?: string[]
}

export interface ImportPreviewSummary {
  rows: number
  willCreate: number
  willUpdate: number
  /** The part of `willUpdate` that brings a DISPOSED asset back to AVAILABLE. */
  willRestore: number
  errors: number
  /** Rows that repeat a record an earlier row of the same file already claims. */
  skipped: number
  /**
   * Phase 24 §4 — rows with no Code, serial number or IMEI: importing the same sheet twice duplicates them.
   * Present only when > 0, so a clean sheet keeps the phase-14 summary shape.
   */
  withoutKey?: number
}

/** The category a sheet was checked against (null for the generic asset template / employees). */
export interface ImportCategoryRef {
  id: string
  name: string
  codePrefix?: string | null
}

/** Answer of `POST /import/preview` — nothing is written. */
export interface ImportPreview {
  type: ImportType
  category: ImportCategoryRef | null
  columns: ImportColumnReport
  rows: ImportPreviewRow[]
  summary: ImportPreviewSummary
  /** The uploaded workbook, echoed back by the server. */
  fileName: string
  sizeBytes: number
}

/** One row that was refused by `POST /import/apply` (the same shape the preview showed). */
export interface ImportApplyRowError {
  row: number
  errors: ImportRowError[]
}

/** A row that repeats a record an earlier row of the same file already claims — reported, not written. */
export interface ImportApplySkippedRow {
  row: number
  reason: string
}

/**
 * Answer of `POST /import/apply` — in one transaction. `updated` includes the `restored` subset (a restored
 * asset is an updated asset that also came back from DISPOSED to AVAILABLE). Employees stay create-only.
 */
export interface ImportApplyResult {
  created: number
  updated: number
  restored: number
  errors: ImportApplyRowError[]
  skipped: ImportApplySkippedRow[]
  /** Phase 24 §4 — the same row warnings the preview shows, so a client that never previewed still sees them. */
  warnings?: { row: number; warnings: ImportRowWarning[] }[]
}

/* ---------- Phase 26 FE-26A: importing DRAFT handovers from the approved proposal ---------- */

/** A line's fate: `ready` and `warning` are both created, `error` blocks the whole apply. */
export type HandoverImportStatus = 'ready' | 'warning' | 'error'
export type HandoverImportKind = 'PHONE' | 'ASSET'
export type HandoverImportSheet = 'Proposal' | 'Accessories'

/**
 * One thing a line has to say: a stable `code` (translated by the screen) and the server's English
 * `message`, which carries the value the code needs (`already in a draft (A-2026-0012)`) and is the
 * fallback when the locale catalogue has no such key yet.
 */
export interface HandoverImportIssue {
  code: string
  message: string
}

/**
 * One line of the proposal workbook. Proposal rows carry `kind`; Accessories rows carry `attachTo` /
 * `attachedToPhone` and no kind of their own — they either become an item of a phone's draft or their
 * own ASSET handover (`becomesOwnRow`).
 */
export interface HandoverImportRow {
  line: number
  sheet: HandoverImportSheet
  kind?: HandoverImportKind | null
  assetCode: string | null
  assetId: string | null
  assetName: string | null
  category: string | null
  employee: string | null
  employeeId: string | null
  employeeName: string | null
  workName: string | null
  department: string | null
  room: string | null
  condition: string | null
  notes: string | null
  status: HandoverImportStatus
  errors: HandoverImportIssue[]
  warnings: HandoverImportIssue[]
  attachTo?: string | null
  attachedToPhone?: string | null
  becomesOwnRow?: boolean
}

/** `total = ready + warning + error`; `attached` counts accessories bound to a phone of this file. */
export interface HandoverImportSummary {
  total: number
  ready: number
  warning: number
  error: number
  phone: number
  asset: number
  accessories: number
  attached: number
}

export interface HandoverImportColumnReport {
  matched: string[]
  ignored: string[]
}

/** Answer of `POST /assignments/import/preview` — every line validated, nothing written. */
export interface HandoverImportPreview {
  summary: HandoverImportSummary
  rows: HandoverImportRow[]
  accessories: HandoverImportRow[]
  /**
   * Headers neither sheet's own column set knows, deduped across the two sheets. Empty for the approved
   * proposal format (its review columns are recognised, not "ignored") — the screen hides the block then.
   */
  ignoredColumns: string[]
  columns: {
    proposal: HandoverImportColumnReport
    accessories: HandoverImportColumnReport & { sheet: boolean }
  }
  fileName: string
  sizeBytes: number
}

/** One DRAFT the apply created. */
export interface HandoverImportDraft {
  line: number
  sheet: HandoverImportSheet
  kind: HandoverImportKind
  type: string
  assignmentId: string
  assignmentCode: string
  employeeId: string
  employeeName: string | null
  assetCode: string
  items: number
  accessories: string[]
}

/** Answer of `POST /assignments/import/apply` — the drafts, all created in one transaction. */
export interface HandoverImportApplyResult {
  created: number
  drafts: HandoverImportDraft[]
  summary: HandoverImportSummary
  phoneDrafts: number
  assetDrafts: number
  accessoriesAttached: number
}

/* ---------- Phase 15 FE-A: bulk edit of assets (PATCH /assets/bulk) ---------- */

/**
 * What a bulk edit sends. An ABSENT key means "leave this field untouched"; `roomId: null` clears the
 * room. `ASSIGNED` is never sent — a handover owns that status — and the route's own status enum only
 * accepts AVAILABLE / IN_REPAIR / DISPOSED (RETURNED is not a state a hand edit may set either).
 */
export interface BulkEditPatch {
  roomId?: string | null
  condition?: Condition
  status?: 'AVAILABLE' | 'IN_REPAIR' | 'DISPOSED'
  categoryId?: string
  notes?: string | null
}

/** One asset the server refused, with its own sentence saying why. */
export interface BulkEditSkipped {
  id: string
  code: string
  name: string
  reason: string
}

/** Answer of `PATCH /assets/bulk`: real changes, assets already holding the values, and the refused ones. */
export interface BulkEditResult {
  updated: number
  unchanged: number
  skipped: BulkEditSkipped[]
}

/* ---------- Phase 15 FE-A: Settings → Clean up old data (POST /admin/purge/*, ADMIN only) ---------- */

/**
 * Phase 22 FE-22B — `accounts` joined the other two entities: a login no employee holds and no handover ever
 * used is a candidate, an assigned / history-referenced one is blocked. Accounts have no status enum to filter
 * on, so the filter is `kind` (ONE value, the accounts list's own single-select) / `isActive` / `olderThan`.
 */
export type PurgeEntity = 'assignments' | 'assets' | 'accounts'

/** The only statuses a purge may touch; ACTIVE / DRAFT assignments are blocked, never filtered for. */
export type PurgeAssignmentStatus = 'RETURNED' | 'CLOSED'
export type PurgeAssetStatus = 'AVAILABLE' | 'DISPOSED'

/** The four account kinds, in the order the select lists them. */
export type PurgeAccountKind = 'GMAIL' | 'WHATSAPP' | 'BITRIX' | 'OTHER'

export interface PurgeAssignmentFilter {
  status?: PurgeAssignmentStatus[]
  /** ISO date: a row is a candidate when its own lifecycle date is older than it. */
  olderThan?: string
  roomId?: string
  departmentTeamId?: string
}

export interface PurgeAssetFilter {
  status?: PurgeAssetStatus[]
  categoryId?: string
  olderThan?: string
  neverAssigned?: boolean
}

/**
 * Accounts (Phase 22). `kind` is one value, never an array — the server's discriminated union rejects an array
 * with a 400, exactly like the accounts list's own single-select filter. `olderThan` compares `Account.createdAt`
 * (a login has no other lifecycle date). There is no keep block for accounts at all.
 */
export interface PurgeAccountFilter {
  kind?: PurgeAccountKind
  isActive?: boolean
  olderThan?: string
}

export type PurgeFilter = PurgeAssignmentFilter | PurgeAssetFilter | PurgeAccountFilter

/** A row the purge keeps, with the server's reason. Guardrails are never overridable. */
export interface PurgeBlockedRow {
  id: string
  label: string
  /** The row's status; for an account, its KIND (accounts have no status enum) — the badge stays meaningful. */
  status: string
  /** Phase 22: accounts carry their kind and active flag beside the shared status slot. */
  kind?: string
  isActive?: boolean
  reason: string
}

/**
 * Phase 16 FE-16B — the keep-list of "keep only what I pick" (docs/PHASE_16_CLEANUP.md §3 / §5).
 *
 * Ids only: the server loads the labels its `kept` reasons print, so a stale id is refused with a 400
 * instead of silently protecting nothing. Only `entity: 'assignments'` has a keep-list — departments,
 * rooms and employees name people, and an asset has none of its own.
 */
export interface PurgeKeepList {
  departmentTeamIds?: string[]
  roomIds?: string[]
  employeeIds?: string[]
}

/** A row the keep-list protects, with the server's own human reason (`kept by department "HR"`). */
export interface PurgeKeptRow {
  id: string
  label: string
  status: string
  reason: string
}

/** The server's translate-me contract: a key in the `bulk` namespace plus the values it interpolates. */
export interface PurgeHint {
  key: string
  params: { count: number }
}

/** Answer of `POST /admin/purge/preview` — nothing is deleted yet. */
export interface PurgePreview {
  entity: PurgeEntity
  willDelete: number
  blockedTotal: number
  /** The first 50 blocked rows; `blockedTotal` carries the real number. */
  blocked: PurgeBlockedRow[]
  /** Up to 10 labels of the rows that will be deleted. */
  sample: string[]
  /** Phase 16: rows the keep-list protects — never deleted, never reported as blocked. */
  keptTotal: number
  /** The first 50 kept rows; `keptTotal` carries the real number. */
  kept: PurgeKeptRow[]
  /** ACTIVE assignments matching the filters (whatever the status filter says) — they can only be returned. */
  activeCandidates: number
  /** The key the UI prints for the hint, e.g. `{ key: 'purge.activeHint', params: { count: 3 } }`. */
  activeHint: PurgeHint | null
}

/** Answer of `POST /admin/purge/apply` — here `blocked` / `kept` are COUNTS (the preview carries the lists). */
export interface PurgeApplyResult {
  entity: PurgeEntity
  deleted: number
  blocked: number
  /** Phase 16: rows the keep-list protected at apply time (0 without a keep-list). */
  kept: number
}
