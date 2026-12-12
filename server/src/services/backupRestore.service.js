'use strict';
/**
 * Phase 14 — card BE-B2: POST /backup/preview + POST /backup/apply (docs/PHASE_14_BACKUP_IMPORT.md §B).
 *
 * Preview reads a `.hvsbackup` produced by BE-B1 (backup.service), decrypts and unzips it with the *same* helpers,
 * and proposes one action per record:
 *   create    nothing with this id and nothing with this natural key exists in the database
 *   update    the same id exists (the record is replaced in place); the same natural key may belong to it
 *   conflict  the same natural key belongs to a DIFFERENT record, or the record belongs to a parent that is
 *             missing / skipped / itself conflicting — the owner has to decide
 * Apply runs the decisions (`skip` | `update` | `new`) in dependency order, one transaction per entity group.
 *
 * Natural keys (the DB's own unique keys — a restore must never trip a P2002):
 *   department name · room code · category name within its parent · category-field key within its category ·
 *   employee fullName + department (plus fullName + room, as the card names it) · account kind + identifier ·
 *   work-identity name within its room · asset code · custom value (asset, field) · phone IMEI / phone asset ·
 *   phone-assignment detail per assignment · assignment code · assignment item (assignment, asset).
 * `returnRecords`, `comparisonFields`, `timelineEntries` and `photos` have no natural key: they match by id only.
 *
 * Decisions:
 *   skip    leave the database alone (a skipped row that already exists stays; a skipped *new* row is not created,
 *           so its children cannot be restored and are reported as errors)
 *   update  write the file's values onto the record the plan matched (the same id, or for a conflict the record
 *           that owns the natural key — the existing id is kept, so children are re-pointed at it)
 *   new     create a second copy with a fresh id and a fresh natural key (asset code / assignment code from the
 *           normal generators, names get " (2)"). Entities whose identity is a (parent, child) pair — custom values,
 *           phone details, phone-assignment details, assignment items — cannot be duplicated, so `new` there
 *           behaves as `update`.
 * No decision means: create → create, update → update, conflict → skip (a conflict is never resolved silently).
 *
 * Never deletes. A record that is not in the file is untouched. Foreign keys are re-pointed through an id map, so a
 * conflict resolved as `update` keeps the existing parent id and every child follows it. `User` rows are never in a
 * backup: `assignment.createdById` becomes the restoring admin, `timelineEntry.createdById` /
 * `returnRecord.returnedById` keep a user id only when that user still exists, `photo.uploadedById` is the admin.
 * An account whose `passwordEnc` cannot be decrypted with this deployment's CREDENTIALS_ENC_KEY (or that travelled
 * without one) is restored with an empty password and a warning — never a 500.
 *
 * Phase 23 BE-23A: the counters are not part of the file. Once the groups are committed, `syncSequencesFromDb` raises
 * every per-prefix counter (and the assignment counter) to the highest code the database holds, so restoring
 * `PHN-000122` / `A-000134` makes the next new phone `PHN-000123` and the next handover `A-000135`.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const prisma = require('../db');
const { keyed, fieldError } = require('../utils/errors');
const { ERROR_KEYS: K } = require('../utils/errorKeys');
const backup = require('./backup.service');
const { resolveStored } = require('./upload.service');
const assetSvc = require('./asset.service');
const assignmentSvc = require('./assignment.service');
const { encrypt, decrypt } = require('../utils/crypto');

const DECISION_VERBS = ['skip', 'update', 'new'];
/** A backup of a clinic database is small, but it holds photos — the JSON 100 kB body limit does not apply here. */
const MAX_BACKUP_BYTES = 256 * 1024 * 1024;

/* ───────────────────────────── value helpers ───────────────────────────── */

/** A problem with ONE record (unknown enum, missing parent, bad date) — reported, never fatal for the run. */
class RowError extends Error {}

const norm = (v) => String(v ?? '').trim().toLowerCase();
const strOrNull = (v) => (v === undefined || v === null ? null : String(v).length ? String(v) : null);
const intOr = (v, fallback) => {
  if (Number.isInteger(v)) return v;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const intOrNull = (v) => (v === undefined || v === null || v === '' ? null : intOr(v, null));
const numOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new RowError(`"${v}" is not a number`);
  return n;
};
const boolOr = (v, fallback) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : fallback);
const dateOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new RowError(`"${v}" is not a valid date`);
  return d;
};
function oneOf(value, allowed, field, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new RowError(`${field} is required`);
  }
  if (!allowed.includes(value)) throw new RowError(`${field} has an unknown value "${value}"`);
  return value;
}
const oneOfOrNull = (value, allowed, field) => (value === undefined || value === null || value === '' ? null : oneOf(value, allowed, field));

const ENUMS = {
  departmentType: ['HOSPITAL', 'CALLCENTER'],
  categoryKind: ['physical', 'digital', 'account'],
  fieldType: ['string', 'number', 'date', 'boolean', 'select', 'textarea'],
  condition: ['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED'],
  assetStatus: ['AVAILABLE', 'ASSIGNED', 'RETURNED', 'DISPOSED', 'IN_REPAIR'],
  employeeStatus: ['ACTIVE', 'LEFT', 'ON_LEAVE'],
  assignmentType: ['PHONE', 'LAPTOP', 'PRINTER', 'SIM', 'GENERAL', 'COMPUTERS', 'MONITORS', 'MOUSE', 'KEYBOARDS', 'HEADPHONES'],
  assignmentStatus: ['DRAFT', 'ACTIVE', 'RETURNED', 'CLOSED'],
  itemRole: ['PRIMARY', 'SIM1', 'SIM2', 'CHARGER_CABLE', 'CHARGER_ADAPTER', 'BUNDLED'],
  eventType: ['ASSIGNED', 'RETURNED', 'REASSIGNED', 'UPDATED', 'DISCREPANCY', 'NOTE'],
  photoType: ['FRONT', 'BACK', 'CONDITION', 'GENERAL'],
  photoContext: ['HANDOVER', 'RETURN'],
  severity: ['INFO', 'WARNING', 'CRITICAL'],
  accountKind: ['GMAIL', 'WHATSAPP', 'BITRIX', 'OTHER'],
  waVariant: ['BUSINESS', 'NORMAL'],
};

/* ───────────────────────────── entity table ───────────────────────────── */

/**
 * Every entity the file carries, in dependency order. Each entry owns:
 *   key / model      the data.json key and the Prisma delegate
 *   name             what the messages call it ("account", "asset", …)
 *   keys(row, ctx)   the natural keys an existing row must not share (empty = id is the only identity)
 *   dupable          false when the identity is a (parent, child) pair — `new` then behaves as `update`
 *   label(row, ctx)  the human label of the preview row
 *   natural(row,ctx) the natural key as the preview shows it
 *   data(row, ctx)   the Prisma values (throws RowError for a record that cannot be written)
 *   createExtra      values only an INSERT gets (createdById / uploadedById — users are never in a file)
 *   fresh(row,ctx,tx) the new natural key for a `new` copy
 *   selfParent       the column that points at another row of the SAME entity (second pass inside the group)
 * `ctx.id(entity, fileId)` → the target id (throws RowError when the parent is not being restored),
 * `ctx.map(...)` the same without throwing, `ctx.file(entity, fileId)` the file row (labels).
 */
const ENTITIES = [
  {
    key: 'departments',
    model: 'departmentTeam',
    name: 'department',
    selfParent: 'parentId',
    dupable: true,
    label: (r) => `Department ${r.name}`,
    natural: (r) => r.name,
    keys: (r) => [`name:${norm(r.name)}`],
    data: (r, ctx) => ({
      name: r.name,
      type: oneOf(r.type, ENUMS.departmentType, 'department.type', 'HOSPITAL'),
      sortOrder: intOr(r.sortOrder, 0),
      parentId: null,
    }),
    fresh: (r, ctx, tx) => freshNatural(r.name, 'name', (v) => freeName(tx, 'departmentTeam', { name: v })),
  },
  {
    key: 'rooms',
    model: 'room',
    name: 'room',
    dupable: true,
    label: (r) => `Room ${r.code}`,
    natural: (r) => r.code,
    keys: (r) => [`code:${norm(r.code)}`],
    data: (r) => ({
      code: r.code,
      teamType: oneOf(r.type, ENUMS.departmentType, 'room.type', 'CALLCENTER'),
      managerEmployeeId: null,
    }),
    fresh: (r, ctx, tx) => freshNatural(r.code, 'code', (v) => freeName(tx, 'room', { code: v })),
  },
  {
    key: 'categories',
    model: 'assetCategory',
    name: 'category',
    selfParent: 'parentId',
    dupable: true,
    label: (r, ctx) => (r.parentId ? `Category ${r.name} (${ctx.file('categories', r.parentId)?.name ?? 'sub'})` : `Category ${r.name}`),
    natural: (r) => r.name,
    keys: (r, ctx) => [`${ctx.map('categories', r.parentId) ?? 'root'}:${norm(r.name)}`],
    data: (r, ctx) => ({
      name: r.name,
      parentId: null,
      codePrefix: r.codePrefix ?? 'AST',
      kind: oneOf(r.kind, ENUMS.categoryKind, 'category.kind', 'physical'),
      isActive: boolOr(r.isActive, true),
    }),
    fresh: (r, ctx, tx) =>
      freshNatural(r.name, 'name', (v) => freeName(tx, 'assetCategory', { name: v, parentId: ctx.map('categories', r.parentId) ?? null })),
  },
  {
    key: 'categoryFields',
    model: 'assetCategoryField',
    name: 'custom column',
    dupable: true,
    label: (r) => `${r.label ?? r.key} (${r.key})`,
    natural: (r) => r.key,
    keys: (r, ctx) => [`${ctx.map('categories', r.categoryId)}:${norm(r.key)}`],
    data: (r, ctx) => ({
      categoryId: ctx.id('categories', r.categoryId),
      key: r.key,
      label: r.label ?? r.key,
      type: oneOf(r.type, ENUMS.fieldType, 'custom column type', 'string'),
      options: r.options ?? null,
      sortOrder: intOr(r.sortOrder, 0),
      required: boolOr(r.required, false),
      isSearchable: boolOr(r.isSearchable, false),
      isIdentifier: boolOr(r.isIdentifier, false),
    }),
    fresh: (r, ctx, tx) =>
      freshNatural(r.key, 'key', (v) => freeName(tx, 'assetCategoryField', { key: v, categoryId: ctx.map('categories', r.categoryId) })),
  },
  {
    key: 'employees',
    model: 'employee',
    name: 'employee',
    dupable: true,
    label: (r, ctx) => {
      const room = r.roomId ? ctx.file('rooms', r.roomId)?.code : null;
      return room ? `${r.fullName} · ${room}` : r.fullName;
    },
    natural: (r, ctx) => {
      const room = r.roomId ? ctx.file('rooms', r.roomId)?.code : null;
      return room ? `${r.fullName} · ${room}` : r.fullName;
    },
    // The DB's unique key is (fullName, departmentTeamId); the card also names fullName + room — both must match.
    keys: (r, ctx) => {
      const out = [`e:${norm(r.fullName)}:${ctx.map('departments', r.departmentTeamId)}`];
      if (r.roomId) out.push(`er:${norm(r.fullName)}:${ctx.map('rooms', r.roomId)}`);
      return out;
    },
    data: (r, ctx) => ({
      fullName: r.fullName,
      departmentTeamId: ctx.id('departments', r.departmentTeamId),
      roomId: r.roomId ? ctx.id('rooms', r.roomId) : null,
      phoneContact: strOrNull(r.phoneContact),
      internalEmail: strOrNull(r.internalEmail),
      status: oneOf(r.status, ENUMS.employeeStatus, 'employee.status', 'ACTIVE'),
      notes: strOrNull(r.notes),
    }),
    fresh: (r, ctx, tx) =>
      freshNatural(r.fullName, 'fullName', (v) => freeName(tx, 'employee', { fullName: v, departmentTeamId: ctx.map('departments', r.departmentTeamId) })),
  },
  {
    key: 'accounts',
    model: 'account',
    name: 'account',
    dupable: true,
    label: (r) => `${r.kind} · ${r.identifier}`,
    natural: (r) => `${r.kind} ${r.identifier}`,
    keys: (r) => [`${r.kind}:${norm(r.identifier)}`],
    data: (r, ctx) => ({
      // assetId / currentAssignmentId point at groups that run later — filled by the assets / assignments group.
      assetId: null,
      kind: oneOf(r.kind, ENUMS.accountKind, 'account.kind'),
      identifier: r.identifier,
      subcategory: strOrNull(r.subcategory),
      email: strOrNull(r.email),
      passwordEnc: ctx.password(r),
      isActive: boolOr(r.isActive, true),
      isWhatsAppBackup: boolOr(r.isWhatsAppBackup, false),
      currentAssignmentId: null,
      notes: strOrNull(r.notes),
    }),
    fresh: (r, ctx, tx) => freshNatural(r.identifier, 'identifier', (v) => freeName(tx, 'account', { identifier: v, kind: r.kind })),
  },
  {
    key: 'workIdentities',
    model: 'workIdentity',
    name: 'seat name',
    dupable: true,
    label: (r) => r.name,
    natural: (r, ctx) => (r.roomId ? `${r.name} · ${ctx.file('rooms', r.roomId)?.code ?? ''}`.trim() : r.name),
    keys: (r, ctx) => [`${ctx.map('rooms', r.roomId) ?? 'none'}:${norm(r.name)}`],
    data: (r, ctx) => ({
      name: r.name,
      roomId: r.roomId ? ctx.id('rooms', r.roomId) : null,
      departmentTeamId: r.departmentTeamId ? ctx.id('departments', r.departmentTeamId) : null,
      isActive: boolOr(r.isActive, true),
      notes: strOrNull(r.notes),
    }),
    fresh: (r, ctx, tx) =>
      freshNatural(r.name, 'name', (v) => freeName(tx, 'workIdentity', { name: v, roomId: ctx.map('rooms', r.roomId) ?? null })),
  },
  {
    key: 'assets',
    model: 'asset',
    name: 'asset',
    dupable: true,
    label: (r) => `${r.code} · ${r.name}`,
    natural: (r) => r.code,
    keys: (r) => [`code:${norm(r.code)}`],
    data: (r, ctx) => ({
      code: r.code,
      categoryId: ctx.id('categories', r.categoryId),
      name: r.name,
      serialNumber: strOrNull(r.serialNumber),
      qty: intOr(r.qty, 1),
      condition: oneOf(r.condition, ENUMS.condition, 'asset.condition', 'GOOD'),
      status: oneOf(r.status, ENUMS.assetStatus, 'asset.status', 'AVAILABLE'),
      roomId: r.roomId ? ctx.id('rooms', r.roomId) : null,
      notes: strOrNull(r.notes),
      currentHolderEmployeeId: r.currentHolderEmployeeId ? ctx.id('employees', r.currentHolderEmployeeId) : null,
    }),
    // A copy gets a code from the category's own sequence (PHN-000123); the sequence may sit below restored codes.
    fresh: async (r, ctx, tx) => {
      const category = await tx.assetCategory.findUnique({ where: { id: ctx.map('categories', r.categoryId) }, select: { codePrefix: true } });
      for (let i = 0; i < 100; i += 1) {
        const code = await assetSvc.nextCode(category?.codePrefix ?? 'AST', tx);
        if (!(await tx.asset.findUnique({ where: { code }, select: { id: true } }))) return { code };
      }
      throw new Error('Could not allocate a free asset code');
    },
  },
  {
    key: 'customValues',
    model: 'assetCustomFieldValue',
    name: 'custom value',
    dupable: false,
    label: (r, ctx) => `${ctx.file('assets', r.assetId)?.code ?? 'asset'} · ${ctx.file('categoryFields', r.fieldId)?.key ?? 'field'}`,
    natural: (r, ctx) => `${ctx.file('assets', r.assetId)?.code ?? r.assetId} / ${ctx.file('categoryFields', r.fieldId)?.key ?? r.fieldId}`,
    keys: (r, ctx) => [`${ctx.map('assets', r.assetId)}:${ctx.map('categoryFields', r.fieldId)}`],
    data: (r, ctx) => ({
      assetId: ctx.id('assets', r.assetId),
      fieldId: ctx.id('categoryFields', r.fieldId),
      value: r.value ?? null,
    }),
  },
  {
    key: 'phoneDetails',
    model: 'phoneDetail',
    name: 'phone detail',
    dupable: false,
    label: (r, ctx) => `IMEI ${r.imei} · ${ctx.file('assets', r.assetId)?.code ?? ''}`.trim(),
    natural: (r) => r.imei,
    keys: (r, ctx) => {
      const out = [`asset:${ctx.map('assets', r.assetId)}`];
      if (r.imei) out.push(`imei:${norm(r.imei)}`);
      return out;
    },
    data: (r, ctx) => ({
      assetId: ctx.id('assets', r.assetId),
      imei: r.imei,
      color: strOrNull(r.color),
      storage: strOrNull(r.storage),
      model: strOrNull(r.model),
      make: strOrNull(r.make),
      carrier: strOrNull(r.carrier),
      operatingSystem: strOrNull(r.operatingSystem),
      appBinary: oneOfOrNull(r.appBinary, ENUMS.waVariant, 'phone.appBinary'),
    }),
  },
  {
    key: 'phoneAssignmentDetails',
    model: 'phoneAssignmentDetail',
    name: 'phone handover detail',
    dupable: false,
    label: (r, ctx) => `Phone details of ${ctx.file('assignments', r.assignmentId)?.assignmentCode ?? 'assignment'}`,
    natural: (r, ctx) => ctx.file('assignments', r.assignmentId)?.assignmentCode ?? r.assignmentId,
    keys: (r, ctx) => [`assignment:${ctx.map('assignments', r.assignmentId)}`],
    data: (r, ctx) => ({
      assignmentId: ctx.id('assignments', r.assignmentId),
      sim1Number: strOrNull(r.sim1Number),
      sim1AssetId: r.sim1AssetId ? ctx.id('assets', r.sim1AssetId) : null,
      wa1Business: boolOr(r.wa1Business, false),
      wa1PhoneNumber: strOrNull(r.wa1PhoneNumber),
      wa1BackupEmail: strOrNull(r.wa1BackupEmail),
      wa1BackupDate: dateOrNull(r.wa1BackupDate),
      wa1BackupUsedGB: numOrNull(r.wa1BackupUsedGB),
      wa1BackupTotalGB: numOrNull(r.wa1BackupTotalGB),
      wa1ChatNormalCount: intOrNull(r.wa1ChatNormalCount),
      wa1ChatArchivedCount: intOrNull(r.wa1ChatArchivedCount),
      wa1AppVariant: oneOfOrNull(r.wa1AppVariant, ENUMS.waVariant, 'wa1AppVariant'),
      sim2Number: strOrNull(r.sim2Number),
      sim2AssetId: r.sim2AssetId ? ctx.id('assets', r.sim2AssetId) : null,
      wa2Business: boolOr(r.wa2Business, false),
      wa2PhoneNumber: strOrNull(r.wa2PhoneNumber),
      wa2BackupEmail: strOrNull(r.wa2BackupEmail),
      wa2BackupDate: dateOrNull(r.wa2BackupDate),
      wa2BackupUsedGB: numOrNull(r.wa2BackupUsedGB),
      wa2BackupTotalGB: numOrNull(r.wa2BackupTotalGB),
      wa2ChatNormalCount: intOrNull(r.wa2ChatNormalCount),
      wa2ChatArchivedCount: intOrNull(r.wa2ChatArchivedCount),
      wa2AppVariant: oneOfOrNull(r.wa2AppVariant, ENUMS.waVariant, 'wa2AppVariant'),
      bitrixAccountId: r.bitrixAccountId ? ctx.id('accounts', r.bitrixAccountId) : null,
      chargerCableAssetId: r.chargerCableAssetId ? ctx.id('assets', r.chargerCableAssetId) : null,
      chargerAdapterAssetId: r.chargerAdapterAssetId ? ctx.id('assets', r.chargerAdapterAssetId) : null,
      notes: strOrNull(r.notes),
    }),
  },
  {
    key: 'assignments',
    model: 'assignment',
    name: 'assignment',
    dupable: true,
    label: (r) => `${r.assignmentCode} · ${r.type}`,
    natural: (r) => r.assignmentCode,
    keys: (r) => [`code:${norm(r.assignmentCode)}`],
    data: (r, ctx) => ({
      assignmentCode: r.assignmentCode,
      type: oneOf(r.type, ENUMS.assignmentType, 'assignment.type'),
      status: oneOf(r.status, ENUMS.assignmentStatus, 'assignment.status', 'ACTIVE'),
      employeeId: ctx.id('employees', r.employeeId),
      workIdentityId: r.workIdentityId ? ctx.id('workIdentities', r.workIdentityId) : null,
      assetId: ctx.id('assets', r.assetId),
      assignedAt: dateOrNull(r.assignedAt),
      expectedReturnAt: dateOrNull(r.expectedReturnAt),
      returnedAt: dateOrNull(r.returnedAt),
      notes: strOrNull(r.notes),
    }),
    // Users are never in a file: the restoring admin becomes the creator of a restored assignment.
    createExtra: (ctx) => ({ createdById: ctx.actorId }),
    fresh: async (r, ctx, tx) => {
      for (let i = 0; i < 100; i += 1) {
        const assignmentCode = await assignmentSvc.nextAssignmentCode(tx);
        if (!(await tx.assignment.findUnique({ where: { assignmentCode }, select: { id: true } }))) return { assignmentCode };
      }
      throw new Error('Could not allocate a free assignment code');
    },
  },
  {
    key: 'assignmentItems',
    model: 'assignmentItem',
    name: 'assignment item',
    dupable: false,
    label: (r, ctx) =>
      `${ctx.file('assignments', r.assignmentId)?.assignmentCode ?? 'assignment'} · ${ctx.file('assets', r.assetId)?.code ?? 'asset'} (${r.role})`,
    natural: (r, ctx) => `${ctx.file('assignments', r.assignmentId)?.assignmentCode ?? ''}/${ctx.file('assets', r.assetId)?.code ?? ''}`,
    keys: (r, ctx) => [`${ctx.map('assignments', r.assignmentId)}:${ctx.map('assets', r.assetId)}`],
    data: (r, ctx) => ({
      assignmentId: ctx.id('assignments', r.assignmentId),
      assetId: ctx.id('assets', r.assetId),
      role: oneOf(r.role, ENUMS.itemRole, 'item.role', 'BUNDLED'),
      conditionAtHandover: oneOf(r.conditionAtHandover, ENUMS.condition, 'item.conditionAtHandover', 'GOOD'),
      returnCondition: oneOfOrNull(r.returnCondition, ENUMS.condition, 'item.returnCondition'),
      isActive: boolOr(r.isActive, true),
    }),
  },
  {
    key: 'returnRecords',
    model: 'returnRecord',
    name: 'return record',
    dupable: true,
    label: (r, ctx) => `Return of ${ctx.file('assignments', r.assignmentId)?.assignmentCode ?? 'assignment'}`,
    natural: (r) => `${r.returnedAt ?? ''}`,
    keys: () => [],
    data: (r, ctx) => ({
      assignmentId: ctx.id('assignments', r.assignmentId),
      returnedAt: dateOrNull(r.returnedAt) ?? new Date(),
      returnedById: ctx.user(r.returnedById),
      returnCondition: oneOfOrNull(r.returnCondition, ENUMS.condition, 'return.returnCondition'),
      returnNotes: strOrNull(r.returnNotes),
    }),
  },
  {
    key: 'comparisonFields',
    model: 'returnComparisonField',
    name: 'comparison field',
    dupable: true,
    label: (r) => `${r.label ?? r.fieldKey}`,
    natural: (r) => r.fieldKey,
    keys: () => [],
    data: (r, ctx) => ({
      returnRecordId: ctx.id('returnRecords', r.returnRecordId),
      fieldKey: r.fieldKey,
      label: r.label ?? r.fieldKey,
      valueAtHandover: r.valueAtHandover ?? null,
      valueAtReturn: r.valueAtReturn ?? null,
      isDiscrepancy: boolOr(r.isDiscrepancy, false),
      severity: oneOf(r.severity, ENUMS.severity, 'comparison.severity', 'INFO'),
    }),
  },
  {
    key: 'timelineEntries',
    model: 'assignmentTimelineEntry',
    name: 'timeline entry',
    dupable: true,
    label: (r) => `${r.eventType} · ${r.createdAt ?? ''}`,
    natural: (r) => `${r.eventType} ${r.createdAt ?? ''}`,
    keys: () => [],
    data: (r, ctx) => ({
      assignmentId: ctx.id('assignments', r.assignmentId),
      assetId: ctx.id('assets', r.assetId),
      employeeId: ctx.id('employees', r.employeeId),
      workIdentityId: r.workIdentityId ? ctx.id('workIdentities', r.workIdentityId) : null,
      eventType: oneOf(r.eventType, ENUMS.eventType, 'timeline.eventType'),
      snapshot: r.snapshot ?? {},
      createdById: ctx.user(r.createdById),
      createdAt: dateOrNull(r.createdAt) ?? new Date(),
    }),
  },
  {
    key: 'photos',
    model: 'photo',
    name: 'photo',
    dupable: true,
    label: (r) => `${r.fileName} (${r.type})`,
    natural: (r) => r.fileName,
    keys: () => [],
    // The file is written before the row (see writeRow); path keeps the exported relative path so the file name survives.
    data: (r, ctx) => ({
      assetId: r.assetId ? ctx.id('assets', r.assetId) : null,
      assignmentId: r.assignmentId ? ctx.id('assignments', r.assignmentId) : null,
      accountId: r.accountId ? ctx.id('accounts', r.accountId) : null,
      type: oneOf(r.type, ENUMS.photoType, 'photo.type', 'GENERAL'),
      context: oneOf(r.context, ENUMS.photoContext, 'photo.context', 'HANDOVER'),
      fileName: r.fileName ?? `${r.id}.bin`,
      path: ctx.photoPath(r),
      mimeType: r.mimeType ?? 'application/octet-stream',
      sizeBytes: ctx.photoSize(r),
      createdAt: dateOrNull(r.createdAt) ?? new Date(),
    }),
    createExtra: (ctx) => ({ uploadedById: ctx.actorId }),
    before: async (r, ctx) => ctx.writePhoto(r),
  },
];

const BY_KEY = new Map(ENTITIES.map((e) => [e.key, e]));

/** One transaction per entity group, in dependency order (doc §B). */
const GROUPS = [
  { entities: ['departments'] },
  { entities: ['rooms'] },
  { entities: ['categories', 'categoryFields'] },
  { entities: ['employees'] },
  { entities: ['accounts'] },
  { entities: ['assets', 'customValues', 'phoneDetails'] },
  { entities: ['workIdentities'] },
  { entities: ['assignments', 'assignmentItems', 'phoneAssignmentDetails'] },
  { entities: ['returnRecords', 'comparisonFields'] },
  { entities: ['timelineEntries'] },
  { entities: ['photos'] },
];

/* ───────────────────────────── reading the file ───────────────────────────── */

/**
 * Decrypt + unzip a `.hvsbackup` and validate its manifest (doc §A: format 1, app handovers-sys).
 * A wrong passphrase is backup.service's 400 WRONG_PASSPHRASE — a clear message, never a stack trace.
 */
function parseBackup(buffer, passphrase) {
  const zipBytes = backup.decryptBackup(buffer, passphrase);
  const entries = backup.readZip(zipBytes);
  const manifestEntry = entries.find((e) => e.name === 'manifest.json');
  const dataEntry = entries.find((e) => e.name === 'data.json');
  if (!manifestEntry || !dataEntry) throw keyed.error(400, 'INVALID_BACKUP', K.backupMissingManifest);
  let manifest;
  let data;
  try {
    manifest = JSON.parse(manifestEntry.data.toString('utf8'));
    data = JSON.parse(dataEntry.data.toString('utf8'));
  } catch {
    throw keyed.error(400, 'INVALID_BACKUP', K.backupManifestInvalidJson);
  }
  if (manifest?.format !== 1) {
    throw keyed.error(400, 'UNSUPPORTED_BACKUP', K.backupUnsupportedFormat, { format: manifest?.format ?? '?' });
  }
  if (manifest?.app !== 'handovers-sys') throw keyed.error(400, 'INVALID_BACKUP', K.backupWrongApp);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw keyed.error(400, 'INVALID_BACKUP', K.backupDataNotObject);
  for (const ent of ENTITIES) {
    if (data[ent.key] !== undefined && !Array.isArray(data[ent.key])) {
      throw keyed.error(400, 'INVALID_BACKUP', K.backupEntityNotList, { entity: ent.key });
    }
  }
  return { manifest, data, entries };
}

/** photoId → ZIP entry, for `photos/<photoId>.<ext>` names (the export names them by photo id). */
function photoEntriesByName(entries) {
  const byPhotoId = new Map();
  for (const entry of entries) {
    const m = /^photos\/([^/]+?)(?:\.[^./]+)?$/.exec(entry.name);
    if (m) byPhotoId.set(m[1], entry);
  }
  return byPhotoId;
}

/* ───────────────────────────── the plan (preview + apply share it) ───────────────────────────── */

const byIdMap = (rows) => new Map(rows.map((r) => [r.id, r]));

/**
 * Compute, per file row, the proposed action against the CURRENT database and the id every child must point at.
 * Rows of an entity are visited parents-first (departments/categories point at themselves), so a child's natural
 * key sees the already-resolved parent id.
 */
function buildPlan(data, existing, decisions = {}) {
  const idMap = {};
  const plan = {};
  for (const ent of ENTITIES) idMap[ent.key] = new Map();

  for (const ent of ENTITIES) {
    const fileRows = parentsFirst(Array.isArray(data[ent.key]) ? data[ent.key] : [], ent.selfParent);
    const dbRows = existing[ent.key] ?? [];
    const byId = byIdMap(dbRows);
    const byKey = new Map();
    for (const row of dbRows) {
      for (const key of ent.keys(row, IDENTITY_CTX)) if (!byKey.has(key)) byKey.set(key, row);
    }

    // File index per entity for labels/natural keys (built lazily, one pass per entity).
    const fileIndex = {};
    const ctx = {
      map: (entity, id) => (id ? idMap[entity].get(id) ?? id : id),
      file: (entity, id) => {
        if (!id) return undefined;
        if (!fileIndex[entity]) fileIndex[entity] = new Map((data[entity] ?? []).map((r) => [r.id, r]));
        return fileIndex[entity].get(id);
      },
    };

    plan[ent.key] = [];
    for (const row of fileRows) {
      const keys = ent.keys(row, ctx);
      const sameId = byId.get(row.id) ?? null;
      const keyOwner = keys.map((k) => byKey.get(k)).find((owner) => owner && (!sameId || owner.id !== sameId.id)) ?? null;

      let action;
      let reason;
      if (sameId && !keyOwner) {
        action = 'update';
        reason = 'This record already exists (same id) — its values are updated, nothing is created';
      } else if (keyOwner) {
        action = 'conflict';
        reason = sameId
          ? `Its natural key is already used by another record (id ${keyOwner.id}) — updating this id would collide`
          : `Same ${ent.name} already exists with a different id (${keyOwner.id}) — the natural key "${ent.natural(row, ctx)}" is taken`;
      } else {
        action = 'create';
        reason = 'Nothing with this id or natural key exists — the record is created';
      }

      const decision = decisions[ent.key]?.[row.id];
      const verb = resolveVerb({ ent, action, decision, hasMatch: !!(sameId || keyOwner) });
      const targetId = targetFor({ ent, action, verb, row, sameId, keyOwner });
      // A `new` copy of a record that still exists leaves the original in place: its children keep pointing at the
      // original (same id), not at the copy. A copy made for a conflict replaces a missing id, so children follow it.
      const childId = verb === 'insert' && action === 'update' && sameId ? sameId.id : targetId;
      if (childId) idMap[ent.key].set(row.id, childId);

      plan[ent.key].push({
        row,
        action,
        reason,
        verb,
        targetId,
        decision: decision ?? null,
        label: ent.label(row, ctx),
        naturalKey: ent.natural(row, ctx),
        // A copy needs a fresh natural key; a row that does not exist yet keeps its own.
        needsFresh: decision === 'new' && !!ent.fresh && action !== 'create',
      });
    }
  }
  return { plan, idMap };
}

/** Departments/categories reference their own entity: write the parents first so a child's key sees the parent id. */
function parentsFirst(rows, selfParent) {
  if (!selfParent) return rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = [];
  const seen = new Set();
  const visit = (row, depth = 0) => {
    if (!row || seen.has(row.id)) return;
    if (depth > 50) return;
    const parent = row[selfParent] ? byId.get(row[selfParent]) : null;
    if (parent) visit(parent, depth + 1);
    if (!seen.has(row.id)) {
      seen.add(row.id);
      out.push(row);
    }
  };
  for (const row of rows) visit(row);
  return out;
}

/**
 * The write verb for one row. No decision = the proposed action; a conflict is never resolved silently.
 * For entities whose identity is a (parent, child) pair `new` cannot exist — it is applied as `update`.
 */
function resolveVerb({ ent, action, decision, hasMatch }) {
  if (decision === 'skip') return 'skip';
  if (decision === 'new') {
    if (ent.fresh) return 'insert'; // the copy gets a fresh natural key (computed inside the transaction)
    if (!ent.dupable) return hasMatch ? 'update' : 'insert'; // (parent, child) identity: cannot be duplicated
    return 'insert'; // no natural key at all (return record, timeline entry, photo): a plain copy
  }
  if (decision === 'update') return action === 'create' ? 'insert' : 'update';
  if (action === 'create') return 'insert';
  if (action === 'update') return 'update';
  return 'skip'; // conflict without a decision
}

/** The id the row is written to (and the id its children must use). */
function targetFor({ ent, action, verb, row, sameId, keyOwner }) {
  if (verb === 'skip') return sameId?.id ?? keyOwner?.id ?? null;
  if (verb === 'update') return action === 'update' ? sameId.id : action === 'conflict' ? keyOwner.id : row.id;
  if (verb === 'insert' && action !== 'create') return crypto.randomUUID(); // a `new` copy gets a fresh id
  return row.id;
}

const IDENTITY_CTX = { map: (entity, id) => (id ?? null), file: () => undefined };

/* ───────────────────────────── preview ───────────────────────────── */

/**
 * POST /backup/preview — decrypt, validate, compare with the database, propose an action per record.
 * Writes nothing.
 */
async function preview({ buffer, passphrase }) {
  const { manifest, data } = parseBackup(buffer, passphrase);
  const existing = await backup.loadDataset();
  const { plan } = buildPlan(data, existing);

  const entities = {};
  const summary = { totals: { create: 0, update: 0, conflict: 0, total: 0 } };
  for (const ent of ENTITIES) {
    const rows = plan[ent.key].map((item) => ({
      id: item.row.id,
      label: item.label,
      naturalKey: item.naturalKey,
      action: item.action,
      reason: item.reason,
    }));
    entities[ent.key] = rows;
    const counts = { create: 0, update: 0, conflict: 0, total: rows.length };
    for (const row of rows) {
      counts[row.action] += 1;
      summary.totals[row.action] += 1;
    }
    summary.totals.total += rows.length;
    summary[ent.key] = counts;
  }

  return {
    manifest: {
      format: manifest.format,
      app: manifest.app,
      exportedAt: manifest.exportedAt ?? null,
      scope: manifest.scope ?? null,
      includesPhotos: !!manifest.includesPhotos,
      includesPasswords: !!manifest.includesPasswords,
      counts: manifest.counts ?? {},
    },
    entities,
    summary,
  };
}

/* ───────────────────────────── apply ───────────────────────────── */

/** `{ "<entity>": { "<file id>": "skip" | "update" | "new" } }` → a validated copy. */
function normalizeDecisions(raw, data) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw keyed.error(400, 'VALIDATION_ERROR', K.decisionsNotObject);
  }
  const fileIds = new Map(ENTITIES.map((ent) => [ent.key, new Set((data[ent.key] ?? []).map((r) => r.id))]));
  const details = [];
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!BY_KEY.has(key)) {
      details.push(fieldError(`decisions.${key}`, K.decisionsUnknownEntity, { entity: key, allowed: ENTITIES.map((e) => e.key).join(', ') }));
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      details.push(fieldError(`decisions.${key}`, K.decisionsMustBeObject));
      continue;
    }
    out[key] = {};
    for (const [id, verb] of Object.entries(value)) {
      if (!DECISION_VERBS.includes(verb)) {
        details.push(fieldError(`decisions.${key}.${id}`, K.decisionsUnknownVerb, { verb, allowed: DECISION_VERBS.join(', ') }));
      } else if (!fileIds.get(key).has(id)) {
        details.push(fieldError(`decisions.${key}.${id}`, K.decisionsNoRecord));
      } else {
        out[key][id] = verb;
      }
    }
  }
  if (details.length) throw keyed.error(400, 'VALIDATION_ERROR', K.decisionsMismatch, undefined, details);
  return out;
}

/**
 * POST /backup/apply — write the file's records (minus the skipped ones) into the database, one transaction per
 * entity group, photo files rewritten into UPLOAD_DIR.
 */
async function apply({ buffer, passphrase, decisions: rawDecisions, actorId }) {
  const { manifest, data, entries } = parseBackup(buffer, passphrase);
  const decisions = normalizeDecisions(rawDecisions, data);
  const [existing, users] = await Promise.all([backup.loadDataset(), prisma.user.findMany({ select: { id: true } })]);
  const { plan, idMap } = buildPlan(data, existing, decisions);

  const result = {
    created: 0,
    updated: 0,
    skipped: 0,
    errors: [],
    warnings: [],
    counts: {},
    manifest: { exportedAt: manifest.exportedAt ?? null, scope: manifest.scope ?? null, includesPhotos: !!manifest.includesPhotos },
  };
  for (const ent of ENTITIES) result.counts[ent.key] = { created: 0, updated: 0, skipped: 0 };

  const ctx = makeContext({ data, entries, plan, idMap, actorId, userIds: new Set(users.map((u) => u.id)), result });

  for (const group of GROUPS) {
    const items = [];
    // Pre-flight each row OUTSIDE the transaction: a bad enum / missing parent / bad date is reported per record
    // and the rest of the group still lands (one bad row must not roll back 300 good ones).
    for (const key of group.entities) {
      const ent = BY_KEY.get(key);
      for (const item of plan[key]) {
        if (item.verb === 'skip') {
          result.skipped += 1;
          result.counts[key].skipped += 1;
          continue;
        }
        try {
          ent.data(item.row, ctx); // validates foreign keys, enums and dates before anything is written
          // A self-parented record (department / category) is written with parentId = null and linked afterwards —
          // make sure the parent will exist before the row is written at all.
          if (ent.selfParent && item.row[ent.selfParent]) ctx.id(key, item.row[ent.selfParent]);
        } catch (e) {
          if (!(e instanceof RowError)) throw e;
          result.errors.push({ entity: key, id: item.row.id, label: item.label, message: e.message });
          result.skipped += 1;
          result.counts[key].skipped += 1;
          // Its children must fail with "… is not being restored", not with a foreign-key error: drop the mapping.
          item.verb = 'skip';
          item.failed = true;
          idMap[key].delete(item.row.id);
          continue;
        }
        items.push({ ent, item });
      }
    }
    if (!items.length) continue;

    const local = { created: 0, updated: 0, skipped: 0 };
    const perEntity = Object.fromEntries(group.entities.map((k) => [k, { created: 0, updated: 0, skipped: 0 }]));
    try {
      await prisma.$transaction(
        async (tx) => {
          for (const { ent, item } of items) await writeRow(tx, ent, item, local, perEntity, ctx);
          await runGroupHooks(group, plan, ctx, tx);
        },
        { timeout: 120000, maxWait: 30000 },
      );
      result.created += local.created;
      result.updated += local.updated;
      for (const key of group.entities) {
        result.counts[key].created += perEntity[key].created;
        result.counts[key].updated += perEntity[key].updated;
      }
    } catch (e) {
      // The group rolled back: nothing it wrote exists, so no child may point at it either.
      for (const { ent, item } of items) idMap[ent.key].delete(item.row.id);
      result.errors.push({
        entity: group.entities.join(' + '),
        message: `The ${group.entities.join(' + ')} group was rolled back: ${e.message}`,
      });
    }
  }

  // Phase 23 BE-23A — a restore keeps the codes (PHN-000122, A-000134) but the per-prefix counters are not part of
  // the file, so move every counter up to the highest code the DATABASE now holds: the next created record must
  // continue after the highest code in use, never collide with one on a label already printed. Read from the
  // database, not from the file, and idempotent — a restore that wrote no codes changes nothing.
  try {
    result.sequences = await assetSvc.syncSequencesFromDb();
  } catch (e) {
    // The rows are committed and are the valuable part; a counter that could not move is reported, not hidden.
    result.warnings.push(`The code counters could not be advanced, so the next new code may collide: ${e.message}`);
  }

  return result;
}

/** Everything the row writers need: id translation, the acting admin, warnings, photo bytes. */
function makeContext({ data, entries, plan, idMap, actorId, userIds, result }) {
  const filesByPhotoId = photoEntriesByName(entries);
  const fileIndex = {};
  const passwordCache = new Map();
  const ctx = {
    actorId,
    plan,
    idMap,
    warnings: result.warnings,
    /** The id a child must point at. A parent that is skipped (and absent from the DB) makes the child impossible. */
    id(entity, fileId) {
      const target = idMap[entity]?.get(fileId);
      if (!target) {
        const parent = BY_KEY.get(entity);
        throw new RowError(`Its ${parent ? parent.name : entity} (${fileId}) is not being restored, so this record cannot be written`);
      }
      return target;
    },
    map(entity, fileId) {
      if (!fileId) return null;
      return idMap[entity]?.get(fileId) ?? fileId;
    },
    file(entity, id) {
      if (!id) return undefined;
      if (!fileIndex[entity]) fileIndex[entity] = new Map((data[entity] ?? []).map((r) => [r.id, r]));
      return fileIndex[entity].get(id);
    },
    has(entity, fileId) {
      return !!(fileId && idMap[entity]?.has(fileId));
    },
    /** Users are never exported; a user id that still exists is kept, anything else becomes the restoring admin. */
    user(id) {
      return id && userIds.has(id) ? id : actorId;
    },
    /** The ciphertext to store; a password this deployment cannot decrypt is replaced by an empty one + a warning. */
    password(row) {
      // Called twice per row (pre-flight + write): resolve once so the warning is reported once.
      if (passwordCache.has(row.id)) return passwordCache.get(row.id);
      const empty = encrypt('');
      let value = empty;
      if (row.passwordEnc) {
        try {
          decrypt(row.passwordEnc);
          value = row.passwordEnc;
        } catch {
          value = empty;
          ctx.warnings.push(
            `Account "${row.identifier}" restored with an EMPTY password — the file's password could not be decrypted with this deployment's CREDENTIALS_ENC_KEY`,
          );
        }
      }
      passwordCache.set(row.id, value);
      return value;
    },
    /** The stored relative path: the exported one when it stays inside UPLOAD_DIR, else a safe restore/ path. */
    photoPath(row) {
      const raw = typeof row.path === 'string' ? row.path.replace(/\\/g, '/') : '';
      if (raw) {
        try {
          resolveStored(raw); // throws on traversal / absolute paths
          return raw;
        } catch {
          /* fall through to a safe path */
        }
      }
      const base = path.basename(raw || row.fileName || `${row.id}.bin`);
      return path.join('restore', new Date().toISOString().slice(0, 7), base);
    },
    photoSize(row) {
      const entry = filesByPhotoId.get(row.id);
      return entry ? entry.data.length : intOr(row.sizeBytes, 0);
    },
    /** Write the ZIP entry next to UPLOAD_DIR under the row's own path. False = no file in the backup (skip the row). */
    async writePhoto(row) {
      const entry = filesByPhotoId.get(row.id);
      if (!entry) {
        ctx.warnings.push(`Photo "${row.fileName ?? row.id}" has no file in the backup (exported without photos?) — the row was skipped`);
        return false;
      }
      const abs = resolveStored(ctx.photoPath(row));
      await fs.promises.mkdir(path.dirname(abs), { recursive: true });
      await fs.promises.writeFile(abs, entry.data, { mode: 0o640 });
      return true;
    },
  };
  return ctx;
}

/** One row: insert with the planned id (and a fresh natural key when it is a copy), or update the matched record. */
async function writeRow(tx, ent, item, local, perEntity, ctx) {
  let row = item.row;
  if (item.needsFresh && ent.fresh) row = { ...row, ...(await ent.fresh(row, ctx, tx)) };
  if (ent.before && !(await ent.before(row, ctx))) {
    local.skipped += 1;
    perEntity[ent.key].skipped += 1;
    return;
  }
  const values = ent.data(row, ctx);
  if (item.verb === 'insert') {
    await tx[ent.model].create({ data: { id: item.targetId, ...values, ...(ent.createExtra ? ent.createExtra(ctx) : {}) } });
    local.created += 1;
    perEntity[ent.key].created += 1;
  } else {
    await tx[ent.model].update({ where: { id: item.targetId }, data: values });
    local.updated += 1;
    perEntity[ent.key].updated += 1;
  }
}

/**
 * Second passes inside a group's transaction — the pointers that cross a group boundary:
 *   departments / categories  parentId (self reference, parents may sit later in the file)
 *   employees                 room.managerEmployeeId (a room is written before its manager exists)
 *   assets                    account.assetId
 *   assignments               account.currentAssignmentId
 */
async function runGroupHooks(group, plan, ctx, tx) {
  const key = group.entities[0];
  if (key === 'departments' || key === 'categories') {
    const ent = BY_KEY.get(key);
    for (const item of plan[key]) {
      if (item.verb === 'skip' || !item.row[ent.selfParent] || !ctx.has(key, item.row[ent.selfParent])) continue;
      const parentId = ctx.id(key, item.row[ent.selfParent]);
      await tx[ent.model].update({ where: { id: item.targetId }, data: { [ent.selfParent]: parentId } });
    }
    return;
  }
  if (key === 'employees') {
    for (const item of plan.rooms) {
      if (item.verb === 'skip' || !item.row.managerEmployeeId || !ctx.has('employees', item.row.managerEmployeeId)) continue;
      await tx.room.update({ where: { id: item.targetId }, data: { managerEmployeeId: ctx.id('employees', item.row.managerEmployeeId) } });
    }
    return;
  }
  if (key === 'assets') {
    for (const item of plan.accounts) {
      if (item.verb === 'skip' || !item.row.assetId || !ctx.has('assets', item.row.assetId)) continue;
      await tx.account.update({ where: { id: item.targetId }, data: { assetId: ctx.id('assets', item.row.assetId) } });
    }
    return;
  }
  if (key === 'assignments') {
    for (const item of plan.accounts) {
      if (item.verb === 'skip' || !item.row.currentAssignmentId || !ctx.has('assignments', item.row.currentAssignmentId)) continue;
      await tx.account.update({ where: { id: item.targetId }, data: { currentAssignmentId: ctx.id('assignments', item.row.currentAssignmentId) } });
    }
  }
}

/** "TR1" → "TR1 (2)" / "TR1 (3)" … — the first value the database does not already use. */
async function freshNatural(base, field, isFree) {
  const root = String(base ?? '').trim() || 'copy';
  if (await isFree(root)) return { [field]: root };
  for (let i = 2; i <= 999; i += 1) {
    const candidate = `${root} (${i})`;
    if (await isFree(candidate)) return { [field]: candidate };
  }
  throw new Error(`Could not find a free "${field}" based on "${root}"`);
}

const freeName = async (tx, model, where) => !(await tx[model].findFirst({ where, select: { id: true } }));

module.exports = { preview, apply, parseBackup, buildPlan, normalizeDecisions, MAX_BACKUP_BYTES, ENTITY_KEYS: ENTITIES.map((e) => e.key) };
