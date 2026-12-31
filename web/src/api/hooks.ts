import { useMutation, useQueries, useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query'
import { API_BASE, ApiError, api, request, toApiError } from './client'
import {
  normAccount, normAsset, normAssignment, normAssignmentDetail, normAuditLog, normCategories, normDepartment, normEmployee, normEmployeeHistory, normField, normList,
  normPhoto, normReportRows, normReturnForm, normReturnResult, normRoom, normTimeline, normUser,
  normWorkIdentity, unwrap, normHandoverHistory,
} from './normalize'
import type {
  Account, AccountAssignmentInfo, AccountBulkDeleteResult, AccountBulkSkipped, AccountBulkUpdateResult, AccountSavePayload, Asset, AssignmentDetail, AuditLogEntry, BackupApplyResult, BackupDecisions,
  BackupExportPayload, BackupPreview, BulkEditPatch, BulkEditResult, BulkEmployeeDeleteResult, BulkEmployeeSkipped, BulkEmployeeStatusResult, BulkReturnResult, Category, CategoryField, CategoryFieldSavePayload,
  CategorySavePayload, Department, DepartmentSavePayload, Employee, EmployeeHistoryEntry, ExportFormat, GenericAssignmentPayload,
  HandoverImportApplyResult, HandoverImportPreview,
  ImportApplyResult, ImportPreview, ImportType, LabelFieldOption, LabelPaper, LabelPaperPreset, LabelSettings, ListResult, PhoneAssignmentPayload, Photo, PurgeApplyResult,
  PurgeEntity, PurgeFilter, PurgeKeepList, PurgePreview, ReportFilters,
  ReportRow, ReportSlug, ReturnResult, Room, TimelineEntry, User, UserSavePayload,
} from './types'

/* eslint-disable @typescript-eslint/no-explicit-any */
type R = Record<string, any>

/* ---------- Auth ---------- */
export const authApi = {
  login: async (username: string, password: string) =>
    normUser((await api.post<R>('/auth/login', { username, password }, { noAuthRetry: true })) as R),
  me: async () => normUser((await api.get<R>('/auth/me')) as R),
  logout: () => api.post('/auth/logout', {}, { noAuthRetry: true }),
}

/* ---------- Categories ---------- */
export function useCategories() {
  return useQuery({
    queryKey: ['categories'],
    queryFn: async (): Promise<Category[]> => normCategories(await api.get('/asset-categories')),
    staleTime: 5 * 60_000,
  })
}

/** All categories incl. their field definitions (used by the read-only designer view). */
export function useCategoriesWithFields() {
  return useQuery({
    queryKey: ['categories', 'with-fields'],
    queryFn: async (): Promise<Category[]> => normCategories(await api.get('/asset-categories', { includeFields: true, includeInactive: true })),
  })
}

export function useCategoryFields(categoryId?: string) {
  return useQuery({
    queryKey: ['category-fields', categoryId],
    enabled: !!categoryId,
    queryFn: async () => {
      const raw = await api.get(`/asset-categories/${categoryId}/fields`)
      return normList(raw, normField).items.sort((a: CategoryField, b: CategoryField) => a.sortOrder - b.sortOrder)
    },
  })
}

function invalidateCategories(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: ['categories'] })
  qc.invalidateQueries({ queryKey: ['category-fields'] })
}

export function useSaveCategory(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: CategorySavePayload) => {
      const raw = id ? await api.patch<R>(`/asset-categories/${id}`, p) : await api.post<R>('/asset-categories', p)
      return unwrap(raw) as R
    },
    onSuccess: () => invalidateCategories(qc),
  })
}

export function useDeleteCategory() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (id: string) => { await api.del(`/asset-categories/${id}`) },
    onSuccess: () => invalidateCategories(qc),
  })
}

/** Create (no fieldId) or update (fieldId) a custom column of a category. */
export function useSaveCategoryField(categoryId?: string, fieldId?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: CategoryFieldSavePayload): Promise<CategoryField> => {
      const raw = fieldId
        ? await api.patch<R>(`/asset-categories/fields/${fieldId}`, p)
        : await api.post<R>(`/asset-categories/${categoryId}/fields`, p)
      return normField(unwrap(raw) as R)
    },
    onSuccess: () => invalidateCategories(qc),
  })
}

export function useDeleteCategoryField() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (fieldId: string) => { await api.del(`/asset-categories/fields/${fieldId}`) },
    onSuccess: () => invalidateCategories(qc),
  })
}

/* ---------- Assets ---------- */
export interface AssetFilters {
  q?: string
  imei?: string
  categoryId?: string
  condition?: string
  status?: string
  hideDisposed?: boolean
  holderId?: string
  roomId?: string
  sort?: string
  order?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

export function useAssets(filters: AssetFilters, enabled = true) {
  return useQuery({
    queryKey: ['assets', filters],
    enabled,
    placeholderData: keepPreviousData,
    // refetchOnWindowFocus is off app-wide, which left the assign pickers stale: an asset added in
    // another tab (a charger, an adapter) never appeared in the dropdown until the page was reloaded.
    // Asset lists are cheap and shared; refreshing them when the user comes back to the tab is right.
    refetchOnWindowFocus: true,
    staleTime: 10_000,
    queryFn: async () => normList(await api.get('/assets', filters as any), normAsset),
  })
}

export function useAsset(id?: string) {
  return useQuery({
    queryKey: ['asset', id],
    enabled: !!id,
    queryFn: async () => {
      const raw = (await api.get<R>(`/assets/${id}`)) as R
      const d = unwrap(raw) as R
      return {
        asset: normAsset(d),
        // The detail endpoint embeds the latest timeline entries (server `timelineEntries`, contract `timeline`).
        timeline: (Array.isArray(d.timelineEntries) ? d.timelineEntries : Array.isArray(d.timeline) ? d.timeline : []).map(normTimeline) as TimelineEntry[],
      }
    },
  })
}

/**
 * Phase 11 FE-Q1 — assets for an explicit id list (the label sheet at `/assets/labels?ids=…`).
 *
 * Bulk printing must survive one bad id: a 404 resolves to `null` for that entry instead of
 * failing the whole batch, and the page simply prints the stickers it could load.
 * Uses its own query key (`asset-label`) — the detail page caches a different shape under `asset`.
 */
export function useAssetsByIds(ids: string[]) {
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: ['asset-label', id],
      enabled: !!id,
      retry: false,
      staleTime: 30_000,
      queryFn: async (): Promise<Asset | null> => {
        try {
          const raw = (await api.get<R>(`/assets/${id}`)) as R
          return normAsset(unwrap(raw) as R)
        } catch (e) {
          if ((e as { status?: number }).status === 404) return null
          throw e
        }
      },
    })),
  })
}

export interface PhonePayload {
  imei: string
  make?: string | null
  model?: string | null
  color?: string | null
  storage?: string | null
  appBinary?: 'BUSINESS' | 'NORMAL' | null
}

export interface AssetPayload {
  name: string
  categoryId?: string
  serialNumber?: string | null
  qty: number
  condition: string
  roomId?: string | null
  notes?: string | null
  customFields: Record<string, unknown>
  phone?: PhonePayload | null
}

export function useSaveAsset(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: AssetPayload): Promise<Asset> => {
      const raw = id ? await api.patch<R>(`/assets/${id}`, p) : await api.post<R>('/assets', p)
      return normAsset(unwrap(raw) as R)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['assets'] })
      if (id) qc.invalidateQueries({ queryKey: ['asset', id] })
    },
  })
}

export interface DeleteAssetResult {
  id: string
  /** true — Phase 17: `DELETE /assets/:id` always archives (status → DISPOSED). No row is ever deleted here. */
  archived: boolean
  /** Pre-Phase-17 flag, still sent by the route: true whenever the asset had assignment history (now always). */
  softDeleted: boolean
}

/**
 * Archive an asset. Phase 17 BE-17A: the route never deletes — it answers `{data:{archived:true,softDeleted:true,
 * status:'DISPOSED'}}` (200) and keeps the row, its history, photos and account rows. A 409 is thrown by the client
 * when the asset is part of an active assignment — the caller surfaces that distinctly.
 */
export function useDeleteAsset(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (): Promise<DeleteAssetResult> => {
      const raw = await api.del<R>(`/assets/${id}`)
      const d = unwrap(raw) as R | null
      return { id, archived: d?.archived === true, softDeleted: d?.softDeleted === true }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['assets'] })
      if (id) qc.invalidateQueries({ queryKey: ['asset', id] })
    },
  })
}

export function useUploadAssetPhotos(assetId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ files, type }: { files: File[]; type: string }): Promise<Photo[]> => {
      const form = new FormData()
      form.append('type', type) // text fields must precede files for multer to see them
      files.forEach((f) => form.append('photos', f))
      const raw = await api.upload<R>(`/assets/${assetId}/photos`, form)
      const d = unwrap(raw)
      return (Array.isArray(d) ? d : []).map(normPhoto)
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['asset', assetId] }),
  })
}

/** Dedicated paginated timeline (contract §9.1). Not implemented server-side yet → callers fall back to the entries embedded in GET /assets/:id. */
export function useAssetTimeline(assetId: string | undefined, page = 1, search = '') {
  return useQuery({
    queryKey: ['asset-timeline', assetId, page, search],
    enabled: !!assetId,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: async () =>
      normList(await api.get(`/assets/${assetId}/timeline`, { page, pageSize: 20, q: search }), normTimeline),
  })
}

/* ---------- Accounts ---------- */

/**
 * Phase 21 / FE-21A — the assignment BE-21A puts on every row (`{ id, assignmentCode, status, assignedAt,
 * employee { id, fullName } }`). `normAccount` is shared with create/edit/decrypt and keeps its narrow row, so
 * the holder is read from the same response here instead of widening another phase's normalizer.
 */
function normAccountAssignment(raw: unknown): AccountAssignmentInfo | null {
  const a = (raw ?? null) as R | null
  if (!a || !a.id) return null
  const emp = (a.employee ?? null) as R | null
  return {
    id: String(a.id),
    assignmentCode: String(a.assignmentCode ?? ''),
    status: String(a.status ?? ''),
    assignedAt: a.assignedAt ? String(a.assignedAt) : null,
    employee: emp && emp.id ? { id: String(emp.id), fullName: String(emp.fullName ?? '') } : null,
  }
}

/**
 * `GET /accounts` — Phase 21 / BE-21A adds `employeeId` (accounts that employee holds), `roomId` (held by
 * someone in that room), `subcategory` (exact, case-insensitive) and `assigned=free|assigned`, the explicit
 * alias of `inUse`. `sort=inUse` orders by the holding assignment.
 */
export function useAccounts(filters: { q?: string; kind?: string; identifier?: string; subcategory?: string; employeeId?: string; roomId?: string; assigned?: 'free' | 'assigned'; isWhatsAppBackup?: boolean; isActive?: boolean; availableForBackup?: 1 | 0 | true | false; sort?: string; order?: 'asc' | 'desc'; page?: number; pageSize?: number }, enabled = true) {
  return useQuery({
    queryKey: ['accounts', filters],
    enabled,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const raw = await api.get('/accounts', filters as any)
      const list = normList(raw, normAccount)
      // The holder is on the SAME payload; map it back by id onto the normalized rows.
      const rows = ((raw as R)?.data ?? []) as R[]
      const byId = new Map(rows.map((r) => [String(r.id), r.currentAssignment]))
      return { ...list, items: list.items.map((a) => ({ ...a, currentAssignment: normAccountAssignment(byId.get(a.id)) })) }
    },
  })
}

/* ---------- Phase 21 FE-21A: bulk active / backup / delete ---------- */

/** One skipped row as the three bulk endpoints send it: `{ id, identifier, reason }`. */
function normAccountBulkSkipped(raw: unknown): AccountBulkSkipped[] {
  if (!Array.isArray(raw)) return []
  return raw.map((s) => {
    const row = (s ?? {}) as R
    return {
      id: String(row.id ?? ''),
      identifier: typeof row.identifier === 'string' && row.identifier ? row.identifier : null,
      reason: String(row.reason ?? ''),
    }
  })
}

const identifiers = (v: unknown): string[] => (Array.isArray(v) ? v.map((n) => String(n)) : [])

/**
 * One of the three bulk routes, 1..100 ids, one row per id in the answer — a batch never fails as a whole.
 * Every one of them changes account rows only: no handover is closed, no assignment row is touched.
 */
function useAccountBulk<B>(path: '/accounts/bulk/active' | '/accounts/bulk/backup' | '/accounts/bulk/delete') {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (body: B): Promise<AccountBulkUpdateResult & AccountBulkDeleteResult> => {
      const data = unwrap(await api.post<R>(path, body)) as R
      return { updated: identifiers(data?.updated), deleted: identifiers(data?.deleted), skipped: normAccountBulkSkipped(data?.skipped) }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['accounts'] })
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] })
      qc.invalidateQueries({ queryKey: ['reports'] })
    },
  })
}

/** `POST /accounts/bulk/active { ids, isActive }` — the flag only; a row already in that state is skipped `unchanged`. */
export function useBulkSetAccountsActive() {
  return useAccountBulk<{ ids: string[]; isActive: boolean }>('/accounts/bulk/active')
}

/** `POST /accounts/bulk/backup { ids, isWhatsAppBackup }` — Gmail only; every other kind is skipped `not an email account`. */
export function useBulkSetAccountsBackup() {
  return useAccountBulk<{ ids: string[]; isWhatsAppBackup: boolean }>('/accounts/bulk/backup')
}

/**
 * `POST /accounts/bulk/delete { ids }` — the server refuses an account that is assigned right now
 * (`assigned to <name> — return the handover first`) and one any handover history used
 * (`used in a handover — set it inactive instead`), and never cascades.
 */
export function useBulkDeleteAccounts() {
  return useAccountBulk<{ ids: string[] }>('/accounts/bulk/delete')
}

export function decryptAccount(id: string) {
  return api.get<R>(`/accounts/${id}/decrypt`).then((r) => String((unwrap(r) as R).password ?? ''))
}

/** Create (id absent) or update (id present) an account. Invalidates the list on save. */
export function useSaveAccount(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: AccountSavePayload): Promise<Account> => {
      const raw = id ? await api.patch<R>(`/accounts/${id}`, p) : await api.post<R>('/accounts', p)
      return normAccount(unwrap(raw) as R)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['accounts'] })
    },
  })
}

export interface DeleteAccountResult {
  id: string
  /** true when the account had assignment history and was soft-deleted (deactivated) instead of hard-deleted. */
  softDeleted: boolean
}

/**
 * Delete an account. Hard-deletes (204) or soft-deletes via `{data:{softDeleted:true}}` (200) when
 * history exists. A 409 is thrown by the client when the account is in use by an active assignment —
 * the caller surfaces that distinctly from a normal delete.
 */
export function useDeleteAccount(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (): Promise<DeleteAccountResult> => {
      const raw = await api.del<R>(`/accounts/${id}`)
      const d = unwrap(raw) as R | null
      return { id, softDeleted: d?.softDeleted === true }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['accounts'] })
    },
  })
}

/* ---------- People & places ---------- */
export function useEmployees(filters: { q?: string; roomId?: string; departmentTeamId?: string; page?: number; pageSize?: number; sort?: string; order?: 'asc' | 'desc' }) {
  return useQuery({
    queryKey: ['employees', filters],
    placeholderData: keepPreviousData,
    queryFn: async () => normList(await api.get('/employees', filters as any), normEmployee),
  })
}

/** Write payload for POST /employees and PATCH /employees/:id (BE-6; `status` is edit-only). */
export interface EmployeeSavePayload {
  fullName: string
  departmentTeamId?: string | null
  roomId?: string | null
  phoneContact?: string | null
  internalEmail?: string | null
  notes?: string | null
  /** Sent only when editing (create defaults to ACTIVE server-side). */
  status?: string | null
}

export interface EmployeeDetail {
  employee: Employee
  history: EmployeeHistoryEntry[]
}

/** Single employee + device history (GET /employees/:id, §5.4). */
export function useEmployee(id?: string) {
  return useQuery({
    queryKey: ['employee', id],
    enabled: !!id,
    queryFn: async (): Promise<EmployeeDetail> => {
      const d = unwrap((await api.get<R>(`/employees/${id}`)) as R) as R
      return {
        employee: normEmployee(d),
        history: (Array.isArray(d.history) ? d.history : []).map(normEmployeeHistory),
      }
    },
  })
}

/** Create (id absent) or update (id present) an employee. Invalidates the list + detail on save. */
export function useSaveEmployee(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: EmployeeSavePayload): Promise<Employee> => {
      const raw = id ? await api.patch<R>(`/employees/${id}`, p) : await api.post<R>('/employees', p)
      return normEmployee(unwrap(raw) as R)
    },
    onSuccess: (e) => {
      qc.invalidateQueries({ queryKey: ['employees'] })
      qc.invalidateQueries({ queryKey: ['employee', id ?? e.id] })
    },
  })
}

export interface DeleteEmployeeResult {
  id: string
  /** true when the employee had history and was soft-deleted (status → LEFT) instead of hard-deleted. */
  softDeleted: boolean
}

/**
 * Delete an employee. Hard-deletes (204) or soft-deletes via `{status:'LEFT'}` (200 `{data:{softDeleted:true}}`).
 * A 409 is thrown by the client when the employee is a room manager / holds active assets — the caller
 * surfaces that distinctly from a normal soft delete.
 */
export function useDeleteEmployee(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (): Promise<DeleteEmployeeResult> => {
      const raw = await api.del<R>(`/employees/${id}`)
      const d = unwrap(raw) as R | null
      return { id, softDeleted: d?.softDeleted === true }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['employees'] })
      qc.removeQueries({ queryKey: ['employee', id] })
      if (typeof id === 'string') qc.invalidateQueries({ queryKey: ['rooms'] })
    },
  })
}

/**
 * Phase 17 FE-17A — `POST /employees/bulk/status` / `POST /employees/bulk/delete` answer one row per id, so a
 * batch can never fail as a whole: an unknown id, an already-current status, and an employee who may not be
 * deleted all come back as a `skipped` row with the server's reason. `fullName` is null when there is no row
 * left to name.
 */
function normBulkEmployeeSkipped(raw: unknown): BulkEmployeeSkipped[] {
  if (!Array.isArray(raw)) return []
  return raw.map((s) => {
    const row = (s ?? {}) as R
    return {
      id: String(row.id ?? ''),
      fullName: typeof row.fullName === 'string' && row.fullName ? row.fullName : null,
      reason: String(row.reason ?? ''),
    }
  })
}

/**
 * Set the status of up to 100 employees in one call (ADMIN/MANAGER). Only the status column changes — no
 * handover is closed and no asset is freed — so just the people lists (and the reports that count them) go stale.
 */
export function useBulkSetEmployeeStatus() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ ids, status }: { ids: string[]; status: 'ACTIVE' | 'LEFT' | 'ON_LEAVE' }): Promise<BulkEmployeeStatusResult> => {
      const data = unwrap(await api.post<R>('/employees/bulk/status', { ids, status })) as R
      return {
        updated: Array.isArray(data?.updated) ? (data.updated as unknown[]).map((n) => String(n)) : [],
        skipped: normBulkEmployeeSkipped(data?.skipped),
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['employees'] })
      qc.invalidateQueries({ queryKey: ['employee'] })
      qc.invalidateQueries({ queryKey: ['reports'] })
    },
  })
}

/**
 * Delete up to 100 employees in one call (ADMIN/MANAGER). An employee with any handover history is refused by
 * the server with a reason instead of being removed — that is what "Left" is for, and the dialog says so.
 */
export function useBulkDeleteEmployees() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ ids }: { ids: string[] }): Promise<BulkEmployeeDeleteResult> => {
      const data = unwrap(await api.post<R>('/employees/bulk/delete', { ids })) as R
      return {
        deleted: Array.isArray(data?.deleted) ? (data.deleted as unknown[]).map((n) => String(n)) : [],
        skipped: normBulkEmployeeSkipped(data?.skipped),
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['employees'] })
      qc.invalidateQueries({ queryKey: ['employee'] })
      qc.invalidateQueries({ queryKey: ['rooms'] })
      qc.invalidateQueries({ queryKey: ['reports'] })
    },
  })
}

export function useRooms() {
  return useQuery({
    queryKey: ['rooms'],
    staleTime: 5 * 60_000,
    queryFn: async () => normList(await api.get('/rooms'), normRoom).items,
  })
}

/** Write payload for POST /rooms and PATCH /rooms/:id (BE-7; `teamType` defaults CALLCENTER server-side). */
export interface RoomPayload {
  code?: string
  teamType?: 'CALLCENTER' | 'HOSPITAL'
  managerEmployeeId?: string | null
}

export function useRoom(id?: string) {
  return useQuery({
    queryKey: ['room', id],
    enabled: !!id,
    queryFn: async () => normRoom(unwrap((await api.get<R>(`/rooms/${id}`)) as R) as R),
  })
}

export function useSaveRoom(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: RoomPayload): Promise<Room> => {
      const raw = id ? await api.patch<R>(`/rooms/${id}`, p) : await api.post<R>('/rooms', p)
      return normRoom(unwrap(raw) as R)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['rooms'] })
      if (id) qc.invalidateQueries({ queryKey: ['room', id] })
    },
  })
}

export function useDeleteRoom(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      await api.del(`/rooms/${id}`)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['rooms'] })
      if (id) qc.invalidateQueries({ queryKey: ['room', id] })
    },
  })
}

export function useDepartments() {
  return useQuery({
    queryKey: ['departments'],
    staleTime: 5 * 60_000,
    queryFn: async () => normList(await api.get('/departments'), normDepartment).items,
  })
}

/** Write payload for POST /departments and PATCH /departments/:id (BE-9). */
export function useSaveDepartment(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: DepartmentSavePayload): Promise<Department> => {
      const raw = id ? await api.patch<R>(`/departments/${id}`, p) : await api.post<R>('/departments', p)
      return normDepartment(unwrap(raw) as R)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['departments'] })
    },
  })
}

export function useDeleteDepartment(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      await api.del(`/departments/${id}`)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['departments'] })
    },
  })
}

export function useWorkIdentities(filters: { q?: string; roomId?: string } = {}) {
  return useQuery({
    queryKey: ['work-identities', filters],
    queryFn: async () => normList(await api.get('/work-identities', filters as any), normWorkIdentity),
  })
}

/** Phase 2 endpoint — not implemented on the server yet; callers handle the 404. */
export function useAssignments(filters: { status?: string; type?: string; q?: string; employeeId?: string; roomId?: string; departmentTeamId?: string; assignedFrom?: string; assignedTo?: string; sort?: string; order?: string; page?: number; pageSize?: number } = {}) {
  return useQuery({
    queryKey: ['assignments', filters],
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => normList(await api.get('/assignments', filters as any), normAssignment),
  })
}

/* ---------- Assignments: detail + return + phone wizard (contract §7, §8) ---------- */

export function useAssignmentDetail(id?: string) {
  return useQuery({
    queryKey: ['assignment', id],
    enabled: !!id,
    retry: false,
    queryFn: async (): Promise<AssignmentDetail> => normAssignmentDetail(await api.get(`/assignments/${id}`)),
  })
}

/** Assignment-scoped timeline (contract §9.2). */
export function useAssignmentTimeline(id: string | undefined, page = 1) {
  return useQuery({
    queryKey: ['assignment-timeline', id, page],
    enabled: !!id,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: async () =>
      normList(await api.get(`/assignments/${id}/timeline`, { page, pageSize: 20 }), normTimeline),
  })
}

/** Pre-filled out-state snapshot for the two-column return comparison (contract §8.1). */
export function useAssignmentReturnForm(id?: string) {
  return useQuery({
    queryKey: ['assignment-return-form', id],
    enabled: !!id,
    retry: false,
    queryFn: async () => normReturnForm(await api.get(`/assignments/${id}/return-form`)),
  })
}

/** Core wizard submit → POST /assignments/phone. Returns the activated assignment (§7.6). */
export function useCreatePhoneAssignment() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: PhoneAssignmentPayload): Promise<AssignmentDetail> => {
      const raw = (await api.post<R>('/assignments/phone', p)) as R
      return normAssignmentDetail(unwrap(raw) as R)
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['assignments'] }),
  })
}

/** Generic assign → POST /assignments/generic (CHANGE 1, BE-5). Assigns any non-phone asset in one call. */
export function useCreateGenericAssignment() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: GenericAssignmentPayload): Promise<AssignmentDetail> => {
      const raw = (await api.post<R>('/assignments/generic', p)) as R
      return normAssignmentDetail(unwrap(raw) as R)
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['assignments'] }),
  })
}

/**
 * `POST /assignments/bulk/return` — Phase 16 FE-16A (docs/PHASE_16_CLEANUP.md §2).
 *
 * Closes 1..100 ACTIVE handovers at once. The server judges every id on its own: a returned one, an id
 * outside the caller's room and an unknown id come back in `skipped[]` with their own reason instead of
 * failing the batch, so the caller always gets a full account of what happened.
 *
 * `returnCondition` is optional on purpose: leaving it out means "every asset keeps its current
 * condition", which is the dialog's default. The call is a real return through the existing engine, so
 * the assets go back to AVAILABLE and the records stay — the lists below are invalidated to show it.
 */
export function useBulkReturnAssignments() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ ids, returnCondition }: { ids: string[]; returnCondition?: string | null }): Promise<BulkReturnResult> => {
      const body = { ids, ...(returnCondition ? { returnCondition } : {}) }
      const data = unwrap(await api.post<R>('/assignments/bulk/return', body)) as R
      return {
        returned: Array.isArray(data?.returned) ? (data.returned as unknown[]).map((c) => String(c)) : [],
        skipped: Array.isArray(data?.skipped)
          ? (data.skipped as R[]).map((s) => ({
              id: String(s?.id ?? ''),
              code: typeof s?.code === 'string' && s.code ? s.code : null,
              reason: String(s?.reason ?? ''),
            }))
          : [],
      }
    },
    onSuccess: () => {
      // Handovers closed, assets freed, accounts unbound: every screen that prints one of those is stale.
      qc.invalidateQueries({ queryKey: ['assignments'] })
      qc.invalidateQueries({ queryKey: ['assignment'] })
      qc.invalidateQueries({ queryKey: ['assets'] })
      qc.invalidateQueries({ queryKey: ['asset'] })
      qc.invalidateQueries({ queryKey: ['attention'] })
      // Phase 20 — the dashboard prints the same counts from one request; a closed handover changes it too.
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] })
      qc.invalidateQueries({ queryKey: ['reports'] })
      qc.invalidateQueries({ queryKey: ['audit-logs'] })
    },
  })
}

/** Upload photos to an assignment after it exists (contract §4.12 pattern) — used post-create. */
export function useUploadAssignmentPhotos(assignmentId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ files, type }: { files: File[]; type: string }): Promise<Photo[]> => {
      const form = new FormData()
      form.append('type', type) // text fields must precede files for multer to see them
      files.forEach((f) => form.append('photos', f))
      const raw = await api.upload<R>(`/assignments/${assignmentId}/photos`, form)
      const d = unwrap(raw)
      return (Array.isArray(d) ? d : []).map(normPhoto)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['assignment', assignmentId] })
      qc.invalidateQueries({ queryKey: ['assignments'] })
    },
  })
}

/** Upload return context photos (front/back) — POST /assignments/:id/return/photos (BE-1). */
export function useUploadReturnPhotos(assignmentId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ files, type }: { files: File[]; type: string }): Promise<Photo[]> => {
      const form = new FormData()
      form.append('type', type) // text fields must precede files for multer to see them
      files.forEach((f) => form.append('photos', f))
      const raw = await api.upload<R>(`/assignments/${assignmentId}/return/photos`, form)
      const d = unwrap(raw)
      return (Array.isArray(d) ? d : []).map(normPhoto)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['assignment-return-form', assignmentId] })
      qc.invalidateQueries({ queryKey: ['assignment', assignmentId] })
      qc.invalidateQueries({ queryKey: ['assignments'] })
    },
  })
}

/** Return submit → POST /assignments/:id/return (contract §8.2). */
export function useSubmitPhoneReturn(assignmentId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: unknown): Promise<ReturnResult> => {
      const raw = (await api.post<R>(`/assignments/${assignmentId}/return`, p)) as R
      return normReturnResult(unwrap(raw) as R)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['assignment', assignmentId] })
      qc.invalidateQueries({ queryKey: ['assignments'] })
      qc.invalidateQueries({ queryKey: ['assignment-timeline', assignmentId] })
    },
  })
}

/* ---------- Users (BE-17 CRUD: POST/PATCH /users, PATCH /users/:id/password) ---------- */

export function useUsers(filters: { q?: string; role?: string; isActive?: boolean; sort?: string; order?: 'asc' | 'desc'; page?: number; pageSize?: number } = {}) {
  return useQuery({
    queryKey: ['users', filters],
    placeholderData: keepPreviousData,
    queryFn: async () => normList(await api.get('/users', filters as any), normUser),
  })
}

/** Create (id absent) or update (id present) a user. Invalidates the list on save. */
export function useSaveUser(id?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: UserSavePayload): Promise<User> => {
      const raw = id ? await api.patch<R>(`/users/${id}`, p) : await api.post<R>('/users', p)
      return normUser(unwrap(raw) as R)
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['users'] }),
  })
}

/**
 * Delete (deactivate) a user. The backend ships no DELETE /users/:id, so this soft-deactivates via
 * PATCH /users/:id `{isActive:false}` (the server revokes all the user's sessions and keeps audit history).
 * A 409 is thrown by the server when the target is the signed-in account — surfaced distinctly by the caller.
 */
export function useDeleteUser(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (): Promise<void> => {
      await api.patch(`/users/${id}`, { isActive: false })
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['users'] }),
  })
}

/** Reset a user's password (PATCH /users/:id/password). Revokes the user's sessions server-side. */
export function useResetUserPassword(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (password: string): Promise<void> => {
      await api.patch(`/users/${id}/password`, { password })
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['users'] }),
  })
}

/* ---------- Audit logs (contract §8 extension — GET /audit-logs, ADMIN only) ---------- */

export interface AuditLogFilters {
  actorId?: string
  action?: string
  targetType?: string
  from?: string
  to?: string
  q?: string
  sort?: string
  order?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

/** Paginated, filterable audit trail. ADMIN-only server-side (audit:read capability). */
export function useAuditLogs(filters: AuditLogFilters) {
  return useQuery({
    queryKey: ['audit-logs', filters],
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<ListResult<AuditLogEntry>> => normList(await api.get('/audit-logs', filters as any), normAuditLog),
  })
}

/* ---------- Reports (contract §10) ---------- */

/** Fetch one report's rows. Keyed by slug + filters so scope changes refetch. */
export function useReport<T extends ReportRow = ReportRow>(slug: ReportSlug, filters: ReportFilters, enabled = true) {
  return useQuery({
    queryKey: ['report', slug, filters],
    enabled,
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<ListResult<T>> => normReportRows<T>(await api.get(`/reports/${slug}`, filters as any), slug),
  })
}

const EXPORT_ACCEPT: Record<ExportFormat, string> = {
  csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

/**
 * Export a report as CSV/XLSX. Fetches the file as a blob and triggers a browser download via a
 * temporary `<a download>`. Returns the chosen filename (or null if the server didn't send one).
 */
export function useExportReport() {
  return useMutation({
    mutationFn: async ({ slug, filters, format }: { slug: ReportSlug; filters: ReportFilters; format: ExportFormat }): Promise<string | null> => {
      const blob = await api.download(`/reports/${slug}/export`, filters as any, EXPORT_ACCEPT[format])
      const ext = format === 'xlsx' ? 'xlsx' : 'csv'
      const fallback = `${slug}-${new Date().toISOString().slice(0, 10)}.${ext}`
      const url = URL.createObjectURL(blob)
      try {
        const a = document.createElement('a')
        a.href = url
        a.download = fallback
        document.body.appendChild(a)
        a.click()
        a.remove()
      } finally {
        URL.revokeObjectURL(url)
      }
      return fallback
    },
  })
}

const ASSET_EXPORT_PATH = '/assets/export'

/** What one finished export left behind: the file's name and the rows the server wrote into it. */
export interface AssetExportResult {
  filename: string
  /** `X-Export-Rows` from the response, or null when the server did not say. */
  rows: number | null
}

/**
 * Phase 25 FE-25A — export the asset list as it is on screen.
 *
 * `GET /assets/export` takes EXACTLY the filters `GET /assets` takes (the server builds both from the
 * same `assetWhere()`), so the caller passes the list's own query object — never a retyped subset, or
 * the file and the screen it was taken from drift apart. No pagination: the file is the whole filtered
 * set, which is also why the server refuses past 5000 rows instead of writing a truncated file.
 *
 * The download is triggered here (the reports' `useExportReport` pattern); the server's
 * `Content-Disposition` names the file and `X-Export-Rows` states its row count, both falling back to
 * `assets-YYYY-MM-DD.<ext>`. A refusal throws `ApiError` — show it with `errorText(err, t)`.
 */
export function useExportAssets() {
  return useMutation({
    mutationFn: async ({ filters, format }: { filters: Record<string, string | number | boolean | null | undefined>; format: ExportFormat }): Promise<AssetExportResult> => {
      const ext = format === 'xlsx' ? 'xlsx' : 'csv'
      const fallback = `assets-${new Date().toISOString().slice(0, 10)}.${ext}`
      const file = await api.downloadFile(ASSET_EXPORT_PATH, { ...filters, format }, EXPORT_ACCEPT[format])
      const filename = file.filename || fallback
      const url = URL.createObjectURL(file.blob)
      try {
        const a = document.createElement('a')
        a.href = url
        a.download = filename
        document.body.appendChild(a)
        a.click()
        a.remove()
      } finally {
        URL.revokeObjectURL(url)
      }
      return { filename, rows: file.rows }
    },
  })
}

/* ---------- Phase 9: asset condition over handovers ---------- */
export function useAssetHandoverHistory(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['asset-handover-history', id],
    enabled: !!id && enabled,
    queryFn: async () => normHandoverHistory(await api.get(`/assets/${id}/handover-history`)),
  })
}

/* ---------- Phase 9: return record + unreturned items ---------- */
import { normReturnRecord } from './normalize'
import type { ResolveUnreturnedPayload } from './types'

export function useReturnRecord(id?: string) {
  return useQuery({
    queryKey: ['return-record', id],
    enabled: !!id,
    retry: false,
    queryFn: async () => normReturnRecord(await api.get(`/assignments/${id}/return-record`)),
  })
}

/* ---------- Phase 11 FE-Q2: the scanner's one box (GET /scan/resolve) ---------- */

/**
 * One entity as the scanner card renders it. The server decides which record a piece of text means
 * (token, URL, uuid, asset code, assignment code, IMEI, serial) and returns the record the user may
 * open — `href` is always an in-app route, never something read off a sticker.
 */
export interface ScanHit {
  type: 'ASSET' | 'ASSIGNMENT'
  id: string
  code: string
  title: string
  subtitle: string
  status: string
  /** In-app path to open, e.g. `/assets/<id>` or `/assignments/<id>`. */
  href: string
  meta: Record<string, unknown>
}

/** Resolve anything the box or the camera can produce. A miss throws `ApiError` (404 NOT_FOUND, server text). */
export function resolveScan(q: string): Promise<ScanHit> {
  return api.get<R>('/scan/resolve', { q }).then((raw) => unwrap(raw) as ScanHit)
}

/** The scan page's one box. A mutation, not a query: each scan is one explicit request. */
export function useScanResolve() {
  return useMutation({ mutationFn: (q: string) => resolveScan(q) })
}

export function useResolveUnreturned(assignmentId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (p: ResolveUnreturnedPayload) => api.post(`/assignments/${assignmentId}/unreturned/resolve`, p),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['return-record', assignmentId] })
      qc.invalidateQueries({ queryKey: ['assignment', assignmentId] })
      qc.invalidateQueries({ queryKey: ['assignment-timeline', assignmentId] })
      qc.invalidateQueries({ queryKey: ['assignments'] })
      qc.invalidateQueries({ queryKey: ['assets'] })
      qc.invalidateQueries({ queryKey: ['asset'] })
      qc.invalidateQueries({ queryKey: ['asset-handover-history'] })
    },
  })
}

/* ---------- Phase 12: label designer (GET/PUT /settings/label) ---------- */

/**
 * The server's defaults, duplicated on purpose: the first paint of a sticker must already be the
 * right size, so a label never flashes 50 × 25 and then jumps. Keep in sync with the exported
 * defaults in `server/src/routes/settings.routes.js`.
 */
export const LABEL_SETTINGS_DEFAULTS: LabelSettings = {
  paper: { preset: '50x25', widthMm: 50, heightMm: 25, columns: 3, gapMm: 1, marginMm: 10 },
  qr: { sizeMm: 22, codeUnderQr: true },
  fields: { name: true, serialNumber: true, imei: true, customKeys: [] },
}

export interface LabelPaperPresetDef {
  id: Exclude<LabelPaperPreset, 'custom'>
  label: string
  paper: Omit<LabelPaper, 'preset'>
}

/** The three sheets the clinic actually buys. Picking one fills every number input. */
export const LABEL_PAPER_PRESETS: LabelPaperPresetDef[] = [
  { id: '50x25', label: '50 × 25 mm · 3 per row', paper: { widthMm: 50, heightMm: 25, columns: 3, gapMm: 1, marginMm: 10 } },
  { id: '70x40', label: '70 × 40 mm · 2 per row', paper: { widthMm: 70, heightMm: 40, columns: 2, gapMm: 2, marginMm: 10 } },
  { id: '38x21.5', label: '38 × 21.5 mm Avery · 5 per row', paper: { widthMm: 38, heightMm: 21.5, columns: 5, gapMm: 0, marginMm: 10 } },
  // The clinic's sticker sheet: 50 × 30 mm landscape, 3 across × 8 down = 24 on one A4. Margin 15 mm and
  // gap 2 mm centre the block and — checked against the row/column maths — land on exactly 8 rows.
  { id: '50x30', label: '50 × 30 mm · 24 per A4 (3 × 8)', paper: { widthMm: 50, heightMm: 30, columns: 3, gapMm: 2, marginMm: 15 } },
]

const LABEL_PRESET_IDS: LabelPaperPreset[] = ['50x25', '70x40', '38x21.5', '50x30', 'custom']

/**
 * A finite number from `v`, or `fallback`. `Number(null)`, `Number('')` and `Number(true)` are 0/1,
 * so anything that is not already a number or a non-blank string is rejected BEFORE `Number()` —
 * otherwise a legacy row with an explicit `null` would size a sticker at 0 mm instead of falling
 * back to the default.
 */
const finite = (v: unknown, fallback: number): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : fallback
  }
  return fallback
}
/** A length/count that must be positive (sticker width, height, QR size, columns). */
const positive = (v: unknown, fallback: number): number => {
  const n = finite(v, fallback)
  return n > 0 ? n : fallback
}
/** A distance that may legitimately be 0 (gap, page margin). */
const nonNegative = (v: unknown, fallback: number): number => {
  const n = finite(v, fallback)
  return n >= 0 ? n : fallback
}
const boolean = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)

/**
 * `GET /settings/label` → a complete object. The server owns validation, but a missing row, an older
 * server or a partially-shaped answer must never leave the sheet without geometry, so every key falls
 * back to the documented default.
 */
export function normLabelSettings(raw: unknown): LabelSettings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as R
  const p = (o.paper && typeof o.paper === 'object' ? o.paper : {}) as R
  const q = (o.qr && typeof o.qr === 'object' ? o.qr : {}) as R
  const f = (o.fields && typeof o.fields === 'object' ? o.fields : {}) as R
  const d = LABEL_SETTINGS_DEFAULTS
  const preset = LABEL_PRESET_IDS.includes(p.preset as LabelPaperPreset) ? (p.preset as LabelPaperPreset) : d.paper.preset
  const customKeys = Array.isArray(f.customKeys) ? f.customKeys.filter((k): k is string => typeof k === 'string') : d.fields.customKeys
  return {
    paper: {
      preset,
      widthMm: positive(p.widthMm, d.paper.widthMm),
      heightMm: positive(p.heightMm, d.paper.heightMm),
      columns: positive(p.columns, d.paper.columns),
      gapMm: nonNegative(p.gapMm, d.paper.gapMm),
      marginMm: nonNegative(p.marginMm, d.paper.marginMm),
    },
    qr: {
      sizeMm: positive(q.sizeMm, d.qr.sizeMm),
      codeUnderQr: boolean(q.codeUnderQr, d.qr.codeUnderQr),
    },
    fields: {
      name: boolean(f.name, d.fields.name),
      serialNumber: boolean(f.serialNumber, d.fields.serialNumber),
      imei: boolean(f.imei, d.fields.imei),
      customKeys,
    },
  }
}

/**
 * The saved design, shared by every machine. `data` is already the server's object; before it answers
 * (or if the request fails) it holds the defaults, so a sticker is never the wrong size.
 */
export function useLabelSettingsQuery() {
  return useQuery({
    queryKey: ['label-settings'],
    placeholderData: LABEL_SETTINGS_DEFAULTS,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async (): Promise<LabelSettings> => normLabelSettings(unwrap(await api.get('/settings/label'))),
  })
}

/** The resolved settings only — the shape every label renderer wants. */
export function useLabelSettings(): LabelSettings {
  return useLabelSettingsQuery().data ?? LABEL_SETTINGS_DEFAULTS
}

/** ADMIN only (the server answers 403 for anyone else). Writes the whole object, as the contract says. */
export function useSaveLabelSettings() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (settings: LabelSettings): Promise<LabelSettings> =>
      normLabelSettings(unwrap(await request('/settings/label', { method: 'PUT', body: settings }))),
    onSuccess: (saved) => {
      qc.setQueryData(['label-settings'], saved)
      // The labels sheet / asset preview read the same key, so they repaint with the saved geometry.
      qc.invalidateQueries({ queryKey: ['label-settings'] })
    },
  })
}

/**
 * Every custom column defined on any category, for the designer's checkboxes:
 * `[{ key, label, type, categories: ['Phones', 'Computers'] }]`, sorted by label by the server.
 */
export function useLabelFields() {
  return useQuery({
    queryKey: ['label-fields'],
    placeholderData: [] as LabelFieldOption[],
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async (): Promise<LabelFieldOption[]> => {
      const raw = await api.get('/settings/label/fields')
      const rows = normList(raw, (x) => x).items
      return rows
        .map((x) => {
          const row = x as R
          return {
            key: String(row.key ?? ''),
            label: String(row.label ?? row.key ?? ''),
            type: String(row.type ?? 'string'),
            categories: Array.isArray(row.categories) ? row.categories.map(String) : [],
          }
        })
        .filter((f) => !!f.key)
        .sort((a, b) => a.label.localeCompare(b.label))
    },
  })
}

/* ---------- Phase 14: encrypted backup + restore (POST /backup/export|preview|apply, ADMIN only) ---------- */

/** The filename the server put in `Content-Disposition`, e.g. `handovers-2026-12-08.hvsbackup`. */
function contentDispositionName(header: string | null): string | null {
  if (!header) return null
  const match = /filename="?([^";]+)"?/i.exec(header)
  return match ? match[1].trim() : null
}

export interface BackupFile {
  filename: string
  /** Byte size of the encrypted file, exactly what the browser saved. */
  size: number
  blob: Blob
}

/**
 * `POST /backup/export` → a real browser download, plus the filename and size for the panel.
 *
 * The answer is a streamed encrypted file, not JSON, so the shared `request()` parser cannot be used:
 * the bytes are fetched as a blob (with the same one-shot session refresh on 401) and handed to a
 * temporary `<a download>`. The object URL is revoked right after the click.
 */
export async function exportBackupFile(payload: BackupExportPayload): Promise<BackupFile> {
  const doFetch = () =>
    fetch(`${API_BASE}/backup/export`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/octet-stream' },
      body: JSON.stringify(payload),
    })

  let res: Response
  try {
    res = await doFetch()
  } catch {
    throw new ApiError(0, 'The server did not answer. Is the API running?', undefined, 'NETWORK_ERROR')
  }
  if (res.status === 401) {
    const ok = await fetch(`${API_BASE}/auth/refresh`, { method: 'POST', credentials: 'include' })
      .then((r) => r.ok)
      .catch(() => false)
    if (ok) res = await doFetch()
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let body: unknown = text
    try { body = JSON.parse(text) } catch { /* keep the raw text, `toApiError` handles it */ }
    throw toApiError(res.status, body)
  }

  const blob = await res.blob()
  const filename =
    contentDispositionName(res.headers.get('Content-Disposition')) ??
    `handovers-${new Date().toISOString().slice(0, 10)}.hvsbackup`
  const url = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
  return { filename, size: blob.size, blob }
}

export function useExportBackup() {
  return useMutation({ mutationFn: exportBackupFile })
}

/** multipart body for the two restore endpoints — text fields first so multer has them before the file. */
function backupForm(file: File, passphrase: string, decisions?: BackupDecisions): FormData {
  const form = new FormData()
  form.append('passphrase', passphrase)
  if (decisions) form.append('decisions', JSON.stringify(decisions))
  form.append('file', file)
  return form
}

/** `POST /backup/preview` — decrypt + compare, writes nothing. */
export function useBackupPreview() {
  return useMutation({
    mutationFn: async ({ file, passphrase }: { file: File; passphrase: string }): Promise<BackupPreview> =>
      unwrap(await api.upload<R>('/backup/preview', backupForm(file, passphrase))) as BackupPreview,
  })
}

/** `POST /backup/apply` — write the non-skipped rows in dependency order; never deletes anything. */
export function useBackupApply() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ file, passphrase, decisions }: { file: File; passphrase: string; decisions: BackupDecisions }): Promise<BackupApplyResult> =>
      unwrap(await api.upload<R>('/backup/apply', backupForm(file, passphrase, decisions))) as BackupApplyResult,
    onSuccess: () => {
      // A restore can touch every table: drop the cached lists so the next screen shows the new data.
      qc.invalidateQueries()
    },
  })
}

/* ---------- Phase 14 FE-X: Excel import (GET /import/template, POST /import/preview|apply, ADMIN only) ---------- */

/** What a real download hands back: the server's filename, the byte size, and the blob itself. */
export interface ImportTemplateFile {
  filename: string
  size: number
  blob: Blob
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * `GET /import/template` → a real browser download, plus the server's filename and size.
 *
 * The answer is an .xlsx stream, not JSON, so (exactly like `exportBackupFile`) the bytes are fetched as
 * a blob with the same one-shot session refresh on 401 and handed to a temporary `<a download>`. The name
 * comes from `Content-Disposition` — the server decides it (it carries the language and the category).
 */
export async function downloadImportTemplate(params: {
  type: ImportType
  categoryId?: string
  /** The template's language: the header row and the readme sheet follow it. */
  lang?: string
}): Promise<ImportTemplateFile> {
  const query = new URLSearchParams({ type: params.type })
  if (params.categoryId) query.set('categoryId', params.categoryId)
  if (params.lang) query.set('lang', params.lang)
  const url = `${API_BASE}/import/template?${query.toString()}`

  const doFetch = () => fetch(url, { credentials: 'include', headers: { Accept: XLSX_MIME } })
  let res: Response
  try {
    res = await doFetch()
  } catch {
    throw new ApiError(0, 'The server did not answer. Is the API running?', undefined, 'NETWORK_ERROR')
  }
  if (res.status === 401) {
    const ok = await fetch(`${API_BASE}/auth/refresh`, { method: 'POST', credentials: 'include' })
      .then((r) => r.ok)
      .catch(() => false)
    if (ok) res = await doFetch()
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let body: unknown = text
    try { body = JSON.parse(text) } catch { /* keep the raw text, `toApiError` handles it */ }
    throw toApiError(res.status, body)
  }

  const blob = await res.blob()
  const filename =
    contentDispositionName(res.headers.get('Content-Disposition')) ?? `${params.type}-template.xlsx`
  const objectUrl = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    a.href = objectUrl
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
  return { filename, size: blob.size, blob }
}

export function useImportTemplateDownload() {
  return useMutation({ mutationFn: downloadImportTemplate })
}

/**
 * multipart body for the two import endpoints — text fields first so multer has them before the file.
 * Phase 24 §2: `matchExisting` (`update` by default, `reject` for the phase-14 refusal) and `restoreArchived`
 * (off by default) decide what happens to a row whose asset already exists; the server zod-parses both.
 * Phase 24 §4: `matchByName` (off by default) lets a row with no Code/serial/IMEI match one same-name,
 * same-room asset instead of creating a duplicate.
 */
function importForm(
  file: File,
  type: ImportType,
  categoryId?: string,
  opts?: { matchExisting?: 'update' | 'reject'; restoreArchived?: boolean; matchByName?: boolean },
): FormData {
  const form = new FormData()
  form.append('type', type)
  if (categoryId) form.append('categoryId', categoryId)
  form.append('matchExisting', opts?.matchExisting ?? 'update')
  form.append('restoreArchived', opts?.restoreArchived ? 'true' : 'false')
  form.append('matchByName', opts?.matchByName ? 'true' : 'false')
  form.append('file', file)
  return form
}

/** What both import mutations accept: the file, the sheet, and Phase 24's upsert switches. */
export interface ImportUploadArgs {
  file: File
  type: ImportType
  categoryId?: string
  matchExisting?: 'update' | 'reject'
  restoreArchived?: boolean
  matchByName?: boolean
}

/** `POST /import/preview` — parse + validate every row, writes nothing. */
export function useImportPreview() {
  return useMutation({
    mutationFn: async ({ file, type, categoryId, matchExisting, restoreArchived, matchByName }: ImportUploadArgs): Promise<ImportPreview> =>
      unwrap(await api.upload<R>('/import/preview', importForm(file, type, categoryId, { matchExisting, restoreArchived, matchByName }))) as ImportPreview,
  })
}

/** `POST /import/apply` — one transaction: creates the new rows, updates the matched ones, never deletes. */
export function useImportApply() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ file, type, categoryId, matchExisting, restoreArchived, matchByName }: ImportUploadArgs): Promise<ImportApplyResult> =>
      unwrap(await api.upload<R>('/import/apply', importForm(file, type, categoryId, { matchExisting, restoreArchived, matchByName }))) as ImportApplyResult,
    onSuccess: (_result, { type }) => {
      // The records belong to one list (and to the reports/dashboard counts).
      qc.invalidateQueries({ queryKey: [type === 'assets' ? 'assets' : type === 'accounts' ? 'accounts' : 'employees'] })
      qc.invalidateQueries({ queryKey: ['reports'] })
    },
  })
}

/* ---------- Phase 26 FE-26A: the approved proposal → DRAFT handovers ---------- */

/**
 * The two handover-import endpoints take one .xlsx and nothing else (the server reads the sheets by
 * NAME, so there is no type/category to send). Both are ADMIN / MANAGER only (`reports:export`).
 */
function handoverImportForm(file: File): FormData {
  const form = new FormData()
  form.append('file', file)
  return form
}

/** `POST /assignments/import/preview` — validate every proposal line, writes nothing. */
export function useHandoverImportPreview() {
  return useMutation({
    mutationFn: async ({ file }: { file: File }): Promise<HandoverImportPreview> =>
      unwrap(await api.upload<R>('/assignments/import/preview', handoverImportForm(file))) as HandoverImportPreview,
  })
}

/**
 * `POST /assignments/import/apply` — one transaction that creates DRAFT handovers; nothing is activated.
 * The list and every count that reads handovers change, so they are invalidated together.
 */
export function useHandoverImportApply() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ file }: { file: File }): Promise<HandoverImportApplyResult> =>
      unwrap(await api.upload<R>('/assignments/import/apply', handoverImportForm(file))) as HandoverImportApplyResult,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['assignments'] })
      qc.invalidateQueries({ queryKey: ['assignment'] })
      qc.invalidateQueries({ queryKey: ['reports'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
      qc.invalidateQueries({ queryKey: ['attention'] })
    },
  })
}

/* ---------- Phase 15 FE-W2: the dashboard's "Needs attention" block (GET /attention) ---------- */

/**
 * One row the panel shows. `label` is display text the server already composed (`CODE — name`),
 * `href` an in-app path, `meta` per-group facts the UI formats itself (a date, a condition, a holder)
 * — dates are never baked into translated text on the server.
 */
export interface AttentionItem {
  id: string
  label: string
  href: string
  meta: Record<string, unknown>
}

/** One of the five groups: the whole number of offenders plus the first five rows, worst first. */
export interface AttentionGroup {
  count: number
  items: AttentionItem[]
}

export interface AttentionData {
  overdueReturns: AttentionGroup
  staleBackups: AttentionGroup
  unreturnedOpen: AttentionGroup
  poorCondition: AttentionGroup
  missingPhotos: AttentionGroup
}

export interface AttentionResult {
  groups: AttentionData
  generatedAt: string | null
}

/** The five group names, in the order the dashboard reads them. */
export const ATTENTION_GROUPS = [
  'overdueReturns', 'staleBackups', 'unreturnedOpen', 'poorCondition', 'missingPhotos',
] as const

export type AttentionGroupKey = (typeof ATTENTION_GROUPS)[number]

/** Force one row into shape: a bad item must never break the dashboard, and `href` only ever navigates inside the app. */
function normAttentionItem(x: R): AttentionItem {
  const meta = x?.meta
  return {
    id: String(x?.id ?? ''),
    label: String(x?.label ?? ''),
    href: typeof x?.href === 'string' && x.href.startsWith('/') ? x.href : '#',
    meta: meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {},
  }
}

/**
 * `GET /attention` — the whole block in one request. Every group is optional in practice: a missing or
 * malformed group becomes a zero group (the card simply collapses) instead of taking the panel down.
 */
export function useAttention(enabled = true) {
  return useQuery({
    queryKey: ['attention'],
    enabled,
    staleTime: 60_000,
    queryFn: async (): Promise<AttentionResult> => {
      const raw = (await api.get<R>('/attention')) as R
      const body = (raw?.data ?? raw ?? {}) as R
      const groups = {} as AttentionData
      for (const key of ATTENTION_GROUPS) {
        const g = (body[key] ?? {}) as R
        const items = Array.isArray(g.items) ? (g.items as R[]).map(normAttentionItem) : []
        const count = Number(g.count)
        groups[key] = { count: Number.isFinite(count) ? count : items.length, items }
      }
      return { groups, generatedAt: typeof raw?.generatedAt === 'string' ? raw.generatedAt : null }
    },
  })
}

/* ---------- Phase 15 FE-A: bulk edit of assets (PATCH /assets/bulk) ---------- */

/**
 * `PATCH /assets/bulk` — one patch over 1..200 assets.
 *
 * An absent key leaves a field untouched and `roomId: null` clears the room. The server judges every
 * asset on its own: one that cannot take the patch comes back in `skipped[]` with its own sentence
 * instead of failing the batch. Assets that already hold the values count as `unchanged`.
 */
export function useBulkEditAssets() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ ids, patch }: { ids: string[]; patch: BulkEditPatch }): Promise<BulkEditResult> =>
      unwrap(await api.patch<R>('/assets/bulk', { ids, patch })) as BulkEditResult,
    onSuccess: () => {
      // The rows moved: the list, every open detail page and the report counts read the new values.
      qc.invalidateQueries({ queryKey: ['assets'] })
      qc.invalidateQueries({ queryKey: ['asset'] })
      qc.invalidateQueries({ queryKey: ['reports'] })
    },
  })
}

/* ---------- Phase 15 FE-A: Settings → Clean up old data (POST /admin/purge/*, ADMIN only) ---------- */

/**
 * Force a preview answer into shape: a malformed piece must never crash the screen that decides
 * whether rows are deleted (the same defensive normalising the attention panel does).
 */
function normPurgePreview(raw: unknown, entity: PurgeEntity): PurgePreview {
  const body = (raw ?? {}) as R
  const blocked = Array.isArray(body.blocked) ? (body.blocked as R[]) : []
  const kept = Array.isArray(body.kept) ? (body.kept as R[]) : []
  const sample = Array.isArray(body.sample) ? (body.sample as unknown[]).map((s) => String(s)) : []
  const count = (v: unknown, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback)
  const hint = (body.activeHint ?? null) as R | null
  return {
    entity: body.entity === 'assets' || body.entity === 'assignments' || body.entity === 'accounts' ? body.entity : entity,
    willDelete: count(body.willDelete),
    blockedTotal: count(body.blockedTotal, blocked.length),
    blocked: blocked.map((b) => ({
      id: String(b?.id ?? ''),
      label: String(b?.label ?? ''),
      status: String(b?.status ?? ''),
      // Phase 22: accounts report their kind + active flag beside the shared `status` slot; the other two
      // entities send neither, so the keys simply stay undefined on their rows.
      ...(b?.kind ? { kind: String(b.kind) } : {}),
      ...(typeof b?.isActive === 'boolean' ? { isActive: b.isActive } : {}),
      reason: String(b?.reason ?? ''),
    })),
    sample,
    // Phase 16 (keep-list): the same defensive shape — a screen that decides about deletions never crashes
    // on a missing field, it reports "nothing kept / no active rows" instead.
    keptTotal: count(body.keptTotal, kept.length),
    kept: kept.map((k) => ({
      id: String(k?.id ?? ''),
      label: String(k?.label ?? ''),
      status: String(k?.status ?? ''),
      reason: String(k?.reason ?? ''),
    })),
    activeCandidates: count(body.activeCandidates),
    activeHint: hint && typeof hint.key === 'string' && hint.key
      ? { key: hint.key, params: { count: count((hint.params as R | undefined)?.count, count(body.activeCandidates)) } }
      : null,
  }
}

/**
 * `POST /admin/purge/preview` — counts, the blocked rows and (Phase 16) the kept rows; writes nothing.
 * `keep` is the optional keep-list of "keep only what I pick" and is only meaningful for assignments.
 */
export function usePurgePreview() {
  return useMutation({
    mutationFn: async ({ entity, filter, keep }: { entity: PurgeEntity; filter: PurgeFilter; keep?: PurgeKeepList }): Promise<PurgePreview> =>
      normPurgePreview(unwrap(await api.post<R>('/admin/purge/preview', { entity, filter, ...(keep ? { keep } : {}) })), entity),
  })
}

/**
 * `POST /admin/purge/apply` — the real delete, in one server transaction.
 *
 * `confirm` is the word the operator typed: the server refuses anything but `DELETE`, so the hook
 * never invents it. The answer carries the real counts (re-evaluated live, not the preview's).
 * `keep` must be the same block the preview ran with — that is what makes the plan the operator saw
 * and the rows that disappear the same set.
 */
export function usePurgeApply() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ entity, filter, keep, confirm }: { entity: PurgeEntity; filter: PurgeFilter; keep?: PurgeKeepList; confirm: string }): Promise<PurgeApplyResult> => {
      const data = unwrap(await api.post<R>('/admin/purge/apply', { entity, filter, ...(keep ? { keep } : {}), confirm })) as R
      return {
        entity,
        deleted: Number.isFinite(Number(data?.deleted)) ? Number(data.deleted) : 0,
        blocked: Number.isFinite(Number(data?.blocked)) ? Number(data.blocked) : 0,
        kept: Number.isFinite(Number(data?.kept)) ? Number(data.kept) : 0,
      }
    },
    onSuccess: (_result, { entity }) => {
      // Every list that could hold a deleted row, plus the counts the dashboard/reports print.
      qc.invalidateQueries({
        queryKey: entity === 'assets' ? ['assets'] : entity === 'accounts' ? ['accounts'] : ['assignments'],
      })
      qc.invalidateQueries({ queryKey: ['asset'] })
      qc.invalidateQueries({ queryKey: ['reports'] })
      qc.invalidateQueries({ queryKey: ['attention'] })
      // Phase 20 — a purge deletes rows the dashboard counts; its one request must not survive it.
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] })
      qc.invalidateQueries({ queryKey: ['audit-logs'] })
    },
  })
}

/* ---------- Phase 15 FE-W1: the command palette's search (GET /search?q=) ---------- */

/** The four buckets the server answers, in the order the palette prints them (spec §4). */
export const SEARCH_GROUPS = ['assets', 'employees', 'assignments', 'accounts'] as const

export type SearchGroupKey = (typeof SEARCH_GROUPS)[number]

/**
 * One result row. The server sends the same five keys for every type, so the palette can render a mixed
 * list without knowing where a row came from: `label` is the whole display text ("PHN-000001 — iPhone 11"),
 * `code` is null for an employee (they have none), `href` is always an in-app route.
 */
export interface SearchRow {
  id: string
  code: string | null
  name: string
  label: string
  href: string
}

export type SearchResults = Record<SearchGroupKey, SearchRow[]>

/** The length the server accepts (`q` 1..100); a longer box is cut rather than answered with a 400. */
const SEARCH_MAX_LENGTH = 100

/**
 * Force one row into shape. A row without an in-app `href` cannot be navigated to, so it is dropped —
 * the palette must never render a dead row or send the browser off-site.
 */
function normSearchRow(x: R): SearchRow | null {
  const id = String(x?.id ?? '')
  const href = typeof x?.href === 'string' && x.href.startsWith('/') ? x.href : ''
  if (!id || !href) return null
  const code = typeof x?.code === 'string' && x.code ? x.code : null
  const name = typeof x?.name === 'string' ? x.name : ''
  return {
    id,
    code,
    name,
    label: typeof x?.label === 'string' && x.label ? x.label : [code, name].filter(Boolean).join(' — '),
    href,
  }
}

/**
 * `GET /search?q=` — the four buckets in one request (Phase 15 BE-W).
 *
 * The hook is disabled for an empty term (the server answers 400 there, and the palette shows its own
 * idle hint instead) and for a term longer than the server accepts. Each bucket is normalised on its own,
 * so one malformed group cannot empty the other three.
 */
export function useSearch(term: string) {
  const q = term.trim().slice(0, SEARCH_MAX_LENGTH)
  return useQuery({
    queryKey: ['search', q],
    enabled: q.length > 0,
    // Typing the same thing twice within half a minute must not hit the API again.
    staleTime: 30_000,
    // An interactive box: one failed request means "show the short error line", not three silent retries
    // while the user waits on a spinner.
    retry: false,
    queryFn: async (): Promise<SearchResults> => {
      const raw = (await api.get<R>('/search', { q })) as R
      const body = (raw?.data ?? raw ?? {}) as R
      const results = {} as SearchResults
      for (const key of SEARCH_GROUPS) {
        const bucket = Array.isArray(body[key]) ? (body[key] as R[]) : []
        results[key] = bucket.map(normSearchRow).filter((row): row is SearchRow => row !== null)
      }
      return results
    },
  })
}

/* ---------- Phase 20 FE-20A: the dashboard, one request (GET /dashboard/summary) ---------- */

/**
 * `GET /dashboard/summary` (docs/PHASE_20_DASHBOARD.md §1) is the whole page: the seven counters, the five
 * attention groups, the WhatsApp backup table, the inventory per room and per department, the condition
 * breakdown, four health numbers and the last ten audit rows.
 *
 * Two rules decide the shape of this hook:
 *  - **Every number on the page comes from here.** The page never counts a fetched list, so no two blocks
 *    can disagree and a paged list can never make a headline number wrong.
 *  - **A missing or malformed block must not take the page down.** Each block is normalised on its own and
 *    falls back to zero/empty, so one odd row costs one line, not the dashboard.
 *
 * `seeAllHref` / `href` are in-app paths: anything that is not a `/`-rooted string is dropped (an external
 * URL in a payload must never become a link on the operator's dashboard).
 */

export interface DashboardCounts {
  assets: number
  available: number
  assigned: number
  employees: number
  activeAssignments: number
  phones: number
  accounts: number
}

/** One attention group plus the list it opens (`seeAllHref`, carrying the same filters as every item). */
export interface DashboardAttentionGroup extends AttentionGroup {
  seeAllHref: string
}

export interface DashboardAttention {
  overdueReturns: DashboardAttentionGroup
  staleBackups: DashboardAttentionGroup
  unreturnedOpen: DashboardAttentionGroup
  poorCondition: DashboardAttentionGroup
  missingPhotos: DashboardAttentionGroup
}

/** One row of the backup table: `daysSince` is whole days and null only when the phone was never backed up. */
export interface DashboardBackupRow {
  assignmentId: string
  assignmentCode: string
  employee: string
  room: string | null
  phoneNumber: string | null
  lastBackupAt: string | null
  daysSince: number | null
  gbUsed: number | null
  gbTotal: number | null
  chatsNormal: number | null
  chatsArchived: number | null
  href: string
}

/** `total`/`stale` count every ACTIVE phone handover; `rows` is the first 20, worst first. */
export interface DashboardBackups {
  total: number
  stale: number
  rows: DashboardBackupRow[]
}

/** One room of the inventory table — 'ASSIGNED' is a name of a status, so `assigned` is its count. */
export interface DashboardRoomRow {
  roomId: string
  code: string
  teamType: string
  employees: number
  assets: number
  assigned: number
  phones: number
}

export interface DashboardDepartmentRow {
  departmentId: string
  name: string
  employees: number
  activeAssignments: number
}

export interface DashboardConditionRow {
  condition: string
  count: number
}

/** The four numbers behind the attention cards, computed server-side from the same rows. */
export interface DashboardHealth {
  poorDamaged: number
  missingPhotos: number
  disposed: number
  staleBackups: number
}

/** One audit row: `summary` is the target's human name, `href` where that target lives in the app. */
export interface DashboardActivityEntry {
  id: string
  at: string | null
  actor: string | null
  action: string
  entity: string | null
  entityId: string | null
  summary: string | null
  href: string | null
}

export interface DashboardSummary {
  /** When the server built the answer — the page prints it, it never stamps its own clock. */
  asOf: string | null
  counts: DashboardCounts
  attention: DashboardAttention
  backups: DashboardBackups
  byRoom: DashboardRoomRow[]
  byDepartment: DashboardDepartmentRow[]
  conditions: DashboardConditionRow[]
  health: DashboardHealth
  activity: DashboardActivityEntry[]
}

/** A number, or `fallback` when the server sent nothing usable (null, '', 'abc'). */
const numOr = (v: unknown, fallback = 0): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

/** A number, or null when the server sent nothing — a missing size must print as '—', never as 0. */
const numOrNull = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null)

/** A string, or '' — for the label/name fields the server always sends but might not. */
const textOr = (v: unknown): string =>
  typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v)

/** An in-app path, or `fallback`: an href that is not `/`-rooted is never rendered as a link. */
const inAppPath = (v: unknown, fallback: string): string =>
  typeof v === 'string' && v.startsWith('/') ? v : fallback

function normDashboardCounts(raw: R | undefined): DashboardCounts {
  const c = raw ?? {}
  return {
    assets: numOr(c.assets),
    available: numOr(c.available),
    assigned: numOr(c.assigned),
    employees: numOr(c.employees),
    activeAssignments: numOr(c.activeAssignments),
    phones: numOr(c.phones),
    accounts: numOr(c.accounts),
  }
}

function normDashboardGroup(raw: R | undefined): DashboardAttentionGroup {
  const g = raw ?? {}
  const items = Array.isArray(g.items) ? (g.items as R[]).map(normAttentionItem) : []
  const count = Number(g.count)
  return {
    count: Number.isFinite(count) ? count : items.length,
    items,
    seeAllHref: inAppPath(g.seeAllHref, '#'),
  }
}

function normDashboardAttention(raw: R | undefined): DashboardAttention {
  const a = raw ?? {}
  return {
    overdueReturns: normDashboardGroup(a.overdueReturns),
    staleBackups: normDashboardGroup(a.staleBackups),
    unreturnedOpen: normDashboardGroup(a.unreturnedOpen),
    poorCondition: normDashboardGroup(a.poorCondition),
    missingPhotos: normDashboardGroup(a.missingPhotos),
  }
}

function normDashboardBackupRow(x: R): DashboardBackupRow {
  return {
    assignmentId: textOr(x?.assignmentId),
    assignmentCode: textOr(x?.assignmentCode),
    employee: textOr(x?.employee),
    room: typeof x?.room === 'string' && x.room ? x.room : null,
    phoneNumber: typeof x?.phoneNumber === 'string' && x.phoneNumber ? x.phoneNumber : null,
    lastBackupAt: typeof x?.lastBackupAt === 'string' ? x.lastBackupAt : null,
    daysSince: numOrNull(x?.daysSince),
    gbUsed: numOrNull(x?.gbUsed),
    gbTotal: numOrNull(x?.gbTotal),
    chatsNormal: numOrNull(x?.chatsNormal),
    chatsArchived: numOrNull(x?.chatsArchived),
    href: inAppPath(x?.href, ''),
  }
}

function normDashboardBackups(raw: R | undefined): DashboardBackups {
  const b = raw ?? {}
  const rows = Array.isArray(b.rows) ? (b.rows as R[]).map(normDashboardBackupRow) : []
  return { total: numOr(b.total), stale: numOr(b.stale), rows }
}

function normDashboardRoom(x: R): DashboardRoomRow {
  return {
    roomId: textOr(x?.roomId),
    code: textOr(x?.code),
    teamType: textOr(x?.teamType),
    employees: numOr(x?.employees),
    assets: numOr(x?.assets),
    assigned: numOr(x?.assigned),
    phones: numOr(x?.phones),
  }
}

function normDashboardActivity(x: R): DashboardActivityEntry {
  return {
    id: textOr(x?.id),
    at: typeof x?.at === 'string' ? x.at : null,
    actor: typeof x?.actor === 'string' && x.actor ? x.actor : null,
    action: textOr(x?.action),
    entity: typeof x?.entity === 'string' && x.entity ? x.entity : null,
    entityId: typeof x?.entityId === 'string' ? x.entityId : null,
    summary: typeof x?.summary === 'string' && x.summary ? x.summary : null,
    href: typeof x?.href === 'string' && x.href.startsWith('/') ? x.href : null,
  }
}

/**
 * `GET /dashboard/summary` — one request for the whole dashboard page.
 *
 * This replaces the five per-block list requests the page used to make (and the separate `GET /attention`
 * the panel made): one round trip, one scope decision on the server, and no client-side counting.
 */
export function useDashboardSummary(enabled = true) {
  return useQuery({
    queryKey: ['dashboard-summary'],
    enabled,
    // The dashboard is a snapshot: opening it twice within a minute must not double the queries, and every
    // mutation that changes a row invalidates this key (see useReturnAssignment / usePurgeApply).
    staleTime: 60_000,
    queryFn: async (): Promise<DashboardSummary> => {
      const body = ((unwrap(await api.get<R>('/dashboard/summary')) ?? {}) as R)
      return {
        asOf: typeof body.asOf === 'string' ? body.asOf : null,
        counts: normDashboardCounts(body.counts as R | undefined),
        attention: normDashboardAttention(body.attention as R | undefined),
        backups: normDashboardBackups(body.backups as R | undefined),
        byRoom: Array.isArray(body.byRoom) ? (body.byRoom as R[]).map(normDashboardRoom) : [],
        byDepartment: Array.isArray(body.byDepartment)
          ? (body.byDepartment as R[]).map((d) => ({
              departmentId: textOr(d?.departmentId),
              name: textOr(d?.name),
              employees: numOr(d?.employees),
              activeAssignments: numOr(d?.activeAssignments),
            }))
          : [],
        conditions: Array.isArray(body.conditions)
          ? (body.conditions as R[]).map((c) => ({ condition: textOr(c?.condition), count: numOr(c?.count) }))
          : [],
        health: {
          poorDamaged: numOr((body.health as R | undefined)?.poorDamaged),
          missingPhotos: numOr((body.health as R | undefined)?.missingPhotos),
          disposed: numOr((body.health as R | undefined)?.disposed),
          staleBackups: numOr((body.health as R | undefined)?.staleBackups),
        },
        activity: Array.isArray(body.activity) ? (body.activity as R[]).map(normDashboardActivity) : [],
      }
    },
  })
}
