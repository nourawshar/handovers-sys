'use strict';
/**
 * Phase 14 BE-B1 — the encrypted `.hvsbackup` export (docs/PHASE_14_BACKUP_IMPORT.md §A).
 *
 * File layout (exact bytes):
 *   "HVB1" (4) | salt (16) | iv (12) | AES-256-GCM ciphertext (n) | auth tag (16)
 *   key = scrypt(passphrase, salt, 32 bytes, N=16384 r=8 p=1)   — every export draws a fresh random salt + iv
 *
 * The plaintext is a ZIP (deflate, fixed 1980-01-01 DOS timestamps, entries sorted by name) holding
 *   manifest.json                 { format:1, app, exportedAt, scope, includesPhotos, includesPasswords, counts }
 *   data.json                     every entity below, ids preserved, dates ISO, JSON-safe
 *   photos/<photoId>.<ext>        the raw files from UPLOAD_DIR — only when includePhotos is on
 *
 * Contract notes this module owns (the restore card, BE-B2, reads data.json and honours these keys):
 *   - keys follow docs/PHASE_14 §A. Where the doc's shorthand differs from the model, the doc's name wins:
 *     `rooms.type` is `Room.teamType`. Keys the doc lists but the model does not have (`categories.sortOrder`,
 *     `assignmentItems.returnedAt`) are not invented; every real column is exported alongside the doc's keys.
 *   - `phoneDetails` is the asset-level `PhoneDetail` row; the assignment-level block the doc also calls
 *     "phoneDetails" (`sim1AssetId`, `wa1*`, `bitrixAccountId`, chargers …) lives on `PhoneAssignmentDetail`
 *     and is exported as `phoneAssignmentDetails` so no data is lost and both tables keep their id.
 *   - `accounts.passwordEnc` is the stored ciphertext and is only exported with `includePasswords`. The file
 *     is encrypted, but a restore on another deployment needs the same CREDENTIALS_ENC_KEY to use it.
 *   - `returnRecords.hasDiscrepancies` is derived from the record's comparisonFields (the model has no column).
 *   - `User` rows never leave the database; `createdById` / `returnedById` / `uploadedById` ids are kept as-is.
 *   - account.currentAssignmentId is nulled when that assignment is outside the scope, so no exported row
 *     points at a record the file does not contain.
 *
 * Determinism: every list is ordered by id, JSON object keys are sorted, ZIP timestamps are fixed, and the
 * scope closure only walks rows that exist — so two exports of the same data produce byte-identical ZIP
 * payloads (only manifest.exportedAt differs).
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const prisma = require('../db');
const { resolveStored } = require('./upload.service');
const { AppError } = require('../utils/errors');

/* ───────────────────────────── AES-256-GCM envelope ───────────────────────────── */

const MAGIC = Buffer.from('HVB1', 'ascii');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;
const PREFIX_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES; // 32
const CHUNK_BYTES = 64 * 1024;
/** Fixed scrypt cost: part of the format, not a per-file setting — a restore only needs the passphrase. */
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const deriveKey = (passphrase, salt) => crypto.scryptSync(Buffer.from(passphrase, 'utf8'), salt, KEY_BYTES, SCRYPT_OPTIONS);

/** Total response body size for a plaintext of `plainLength` bytes (GCM adds the tag, nothing else). */
const encryptedLength = (plainLength) => PREFIX_BYTES + plainLength + TAG_BYTES;

/**
 * The response body as a stream: magic+salt+iv, the ciphertext in 64 KiB chunks, then the auth tag.
 * The route sets Content-Length from `encryptedLength(zip.length)`; backpressure is the stream's.
 */
function createExportStream(plain, passphrase) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  const header = Buffer.concat([MAGIC, salt, iv]);
  async function* chunks() {
    yield header;
    for (let i = 0; i < plain.length; i += CHUNK_BYTES) {
      const out = cipher.update(plain.subarray(i, i + CHUNK_BYTES));
      if (out.length) yield out;
    }
    yield cipher.final();
    yield cipher.getAuthTag();
  }
  return Readable.from(chunks());
}

/** Whole-file form of createExportStream (tests, scripts). Same bytes a request would stream. */
function encryptBackup(plain, passphrase) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, body, cipher.getAuthTag()]);
}

/**
 * Decrypt a `.hvsbackup` buffer and answer the ZIP bytes. Exported for the restore card (BE-B2) and tests.
 * A wrong passphrase and an unknown file are both 400s with a message fit for the UI — never a stack trace.
 */
function decryptBackup(file, passphrase) {
  const buf = Buffer.isBuffer(file) ? file : Buffer.from(file);
  if (buf.length < PREFIX_BYTES + TAG_BYTES) throw new AppError(400, 'INVALID_BACKUP', 'This is not a handovers backup file');
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new AppError(400, 'INVALID_BACKUP', 'This is not a handovers backup file (wrong file header)');
  }
  const salt = buf.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
  const iv = buf.subarray(MAGIC.length + SALT_BYTES, PREFIX_BYTES);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const body = buf.subarray(PREFIX_BYTES, buf.length - TAG_BYTES);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new AppError(400, 'WRONG_PASSPHRASE', 'Wrong passphrase — the file could not be decrypted');
  }
}

/* ───────────────────────────── ZIP writer / reader ───────────────────────────── */

const ZIP32_MAX = 0xffffffff;
/** 1980-01-01 00:00 — the earliest DOS timestamp; fixed so an export does not depend on file mtimes. */
const DOS_DATE = 0x0021;
const ZIP_FLAG_UTF8 = 0x0800;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Build a ZIP (deflate, or store when deflate does not pay) from `[{ name, data }]`.
 * Entries are sorted by name and every timestamp is fixed, so the same entries always give the same bytes.
 */
function buildZip(entries) {
  if (entries.length > 0xffff) throw new Error('Too many files for a 32-bit ZIP');
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);
    if (offset + 30 + nameBuf.length + body.length > ZIP32_MAX) throw new Error('Backup exceeds the 4 GB ZIP limit');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(ZIP_FLAG_UTF8, 6); // UTF-8 file name
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time 00:00
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    parts.push(local, nameBuf, body);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); // central directory signature
    entry.writeUInt16LE(20, 4); // version made by
    entry.writeUInt16LE(20, 6); // version needed
    entry.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt16LE(0, 30); // extra
    entry.writeUInt16LE(0, 32); // comment
    entry.writeUInt16LE(0, 34); // disk start
    entry.writeUInt16LE(0, 36); // internal attrs
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // -rw-r--r--
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(0, 4); // this disk
  end.writeUInt16LE(0, 6); // disk with the directory
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment length
  return Buffer.concat([...parts, directory, end]);
}

/**
 * Read a ZIP built by `buildZip` (or any stored/deflated ZIP). Returns `[{ name, data }]` in directory order and
 * verifies each entry's CRC — a truncated or tampered plaintext must fail loudly, not half-restore.
 * Exported for the restore card (BE-2) and the export tests.
 */
function readZip(buf) {
  const from = Math.max(0, buf.length - 0xffff - 22);
  let end = -1;
  for (let i = buf.length - 22; i >= from; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new AppError(400, 'INVALID_BACKUP', 'The backup payload is not a ZIP archive');
  const count = buf.readUInt16LE(end + 10);
  let ptr = buf.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new AppError(400, 'INVALID_BACKUP', 'The backup ZIP directory is corrupt');
    const method = buf.readUInt16LE(ptr + 10);
    const crc = buf.readUInt32LE(ptr + 16);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const size = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new AppError(400, 'INVALID_BACKUP', `The backup ZIP entry ${name} is corrupt`);
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new AppError(400, 'INVALID_BACKUP', `The backup ZIP entry ${name} uses an unsupported compression method`);
    if (data.length !== size || crc32(data) !== crc) throw new AppError(400, 'INVALID_BACKUP', `The backup ZIP entry ${name} failed its checksum`);
    entries.push({ name, data });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/* ───────────────────────────── the dataset ───────────────────────────── */

/**
 * The entity lists in dependency order. Each key is both a data.json key and a Prisma model reader — the one
 * place where the file format is mapped to tables.
 */
const ENTITIES = [
  ['departments', 'departmentTeam'],
  ['rooms', 'room'],
  ['categories', 'assetCategory'],
  ['categoryFields', 'assetCategoryField'],
  ['employees', 'employee'],
  ['accounts', 'account'],
  ['workIdentities', 'workIdentity'],
  ['assets', 'asset'],
  ['customValues', 'assetCustomFieldValue'],
  ['phoneDetails', 'phoneDetail'],
  ['phoneAssignmentDetails', 'phoneAssignmentDetail'],
  ['assignments', 'assignment'],
  ['assignmentItems', 'assignmentItem'],
  ['returnRecords', 'returnRecord'],
  ['comparisonFields', 'returnComparisonField'],
  ['timelineEntries', 'assignmentTimelineEntry'],
  ['photos', 'photo'],
];

/** Every row of every entity, ordered by id so the same database always serialises the same way. */
async function loadDataset() {
  const db = {};
  const rows = await Promise.all(ENTITIES.map(([, model]) => prisma[model].findMany({ orderBy: { id: 'asc' } })));
  ENTITIES.forEach(([key], i) => {
    db[key] = rows[i];
  });
  return db;
}

/** 400 naming every scope id that does not exist — a typo must not silently export an empty (or huge) file. */
function assertScopeIdsExist(db, scope) {
  const byList = {
    roomIds: new Set(db.rooms.map((r) => r.id)),
    departmentIds: new Set(db.departments.map((r) => r.id)),
    assignmentIds: new Set(db.assignments.map((r) => r.id)),
  };
  const details = [];
  for (const [key, set] of Object.entries(byList)) {
    for (const id of scope[key] ?? []) {
      if (!set.has(id)) details.push({ path: `scope.${key}`, message: `No record with id ${id}` });
    }
  }
  if (details.length) {
    throw new AppError(400, 'VALIDATION_ERROR', 'The scope names a record that does not exist', details);
  }
}

/**
 * Which rows the file contains. Starts from the scope's own records and closes over everything they reference
 * (assignment → employee, assets, seat name, accounts; asset → category + custom columns; …) until nothing new
 * appears, so the file is self-contained: every exported foreign key points at an exported row (User ids aside).
 *
 * Scope semantics (doc §A):
 *   { all: true }                 everything in the database
 *   { roomIds: [...] }            the rooms, the employees sitting in them, the assets located in them, the
 *                                 assignments of those employees/assets — plus the closure below
 *   { departmentIds: [...] }      the departments (and their parents), their employees, those employees'
 *                                 assignments — plus the closure below
 *   { assignmentIds: [...] }      exactly those assignments — plus the closure below
 */
function computeSelection(db, scope) {
  const selection = {};
  for (const [key] of ENTITIES) selection[key] = new Set();
  if (scope.all) {
    for (const [key] of ENTITIES) for (const row of db[key]) selection[key].add(row.id);
    return selection;
  }

  const index = {};
  for (const [key] of ENTITIES) index[key] = new Map(db[key].map((row) => [row.id, row]));

  let changed = true;
  const add = (key, id) => {
    if (id && index[key].has(id) && !selection[key].has(id)) {
      selection[key].add(id);
      changed = true;
    }
  };

  const roomIds = new Set(scope.roomIds ?? []);
  const departmentIds = new Set(scope.departmentIds ?? []);
  const assignmentIds = new Set(scope.assignmentIds ?? []);

  for (const id of roomIds) add('rooms', id);
  for (const id of departmentIds) add('departments', id);
  for (const id of assignmentIds) add('assignments', id);
  if (roomIds.size) {
    for (const row of db.employees) if (row.roomId && roomIds.has(row.roomId)) add('employees', row.id);
    for (const row of db.assets) if (row.roomId && roomIds.has(row.roomId)) add('assets', row.id);
    for (const row of db.workIdentities) if (row.roomId && roomIds.has(row.roomId)) add('workIdentities', row.id);
  }
  if (departmentIds.size) {
    for (const row of db.employees) if (departmentIds.has(row.departmentTeamId)) add('employees', row.id);
  }
  // The scope's own assignments — decided ONCE, from the seed only, so an asset pulled in by an assignment
  // does not drag its whole history (and the employees of other rooms) into a room backup.
  if (!assignmentIds.size) {
    for (const row of db.assignments) {
      if (selection.employees.has(row.employeeId) || selection.assets.has(row.assetId)) add('assignments', row.id);
    }
  }

  let guard = 0;
  while (changed && guard < 100) {
    changed = false;
    for (const id of selection.assignments) {
      const row = index.assignments.get(id);
      add('employees', row.employeeId);
      add('assets', row.assetId);
      add('workIdentities', row.workIdentityId);
    }
    for (const row of db.assignmentItems) {
      if (!selection.assignments.has(row.assignmentId)) continue;
      add('assignmentItems', row.id);
      add('assets', row.assetId);
    }
    for (const row of db.phoneAssignmentDetails) {
      if (!selection.assignments.has(row.assignmentId)) continue;
      add('phoneAssignmentDetails', row.id);
      for (const key of ['sim1AssetId', 'sim2AssetId', 'chargerCableAssetId', 'chargerAdapterAssetId']) add('assets', row[key]);
      add('accounts', row.bitrixAccountId);
    }
    for (const row of db.phoneDetails) if (selection.assets.has(row.assetId)) add('phoneDetails', row.id);
    for (const row of db.customValues) if (selection.assets.has(row.assetId)) add('customValues', row.id);
    for (const id of selection.assets) add('categories', index.assets.get(id).categoryId);
    for (const id of selection.customValues) {
      const field = index.categoryFields.get(index.customValues.get(id).fieldId);
      if (field) add('categories', field.categoryId);
    }
    for (const row of db.categoryFields) if (selection.categories.has(row.categoryId)) add('categoryFields', row.id);
    for (const row of db.categories) if (selection.categories.has(row.id) && row.parentId) add('categories', row.parentId);
    for (const id of selection.employees) {
      const row = index.employees.get(id);
      add('rooms', row.roomId);
      add('departments', row.departmentTeamId);
    }
    for (const id of selection.workIdentities) {
      const row = index.workIdentities.get(id);
      add('rooms', row.roomId);
      add('departments', row.departmentTeamId);
    }
    for (const id of selection.assets) {
      const row = index.assets.get(id);
      add('rooms', row.roomId);
      add('employees', row.currentHolderEmployeeId);
    }
    for (const id of selection.rooms) add('employees', index.rooms.get(id).managerEmployeeId);
    for (const row of db.departments) if (selection.departments.has(row.id) && row.parentId) add('departments', row.parentId);
    for (const row of db.accounts) {
      if (row.assetId && selection.assets.has(row.assetId)) add('accounts', row.id);
      if (row.currentAssignmentId && selection.assignments.has(row.currentAssignmentId)) add('accounts', row.id);
    }
    for (const row of db.returnRecords) if (selection.assignments.has(row.assignmentId)) add('returnRecords', row.id);
    for (const row of db.comparisonFields) if (selection.returnRecords.has(row.returnRecordId)) add('comparisonFields', row.id);
    for (const row of db.timelineEntries) {
      if (!selection.assignments.has(row.assignmentId)) continue;
      add('timelineEntries', row.id);
      // The entry repeats the assignment's employee / seat name; keep them resolvable even if the assignment's
      // own links were edited since (legacy rows).
      add('employees', row.employeeId);
      add('workIdentities', row.workIdentityId);
    }
    for (const row of db.photos) {
      if (
        (row.assetId && selection.assets.has(row.assetId)) ||
        (row.assignmentId && selection.assignments.has(row.assignmentId)) ||
        (row.accountId && selection.accounts.has(row.accountId))
      ) {
        add('photos', row.id);
      }
    }
  }
  return selection;
}

/* ───────────────────────────── shaping data.json ───────────────────────────── */

/** Dates as ISO strings, Prisma Decimal as a JSON number, object keys sorted — everything JSON-safe and stable. */
function jsonSafe(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && typeof value.toNumber === 'function' && typeof value.toFixed === 'function') {
    return value.toNumber(); // Prisma.Decimal (backup sizes are JSON numbers per API_CONTRACT)
  }
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = jsonSafe(value[key]);
    return out;
  }
  return value;
}

/**
 * data.json for one selection. Keys per docs/PHASE_14 §A; `hasDiscrepancies` is derived, the rest are columns.
 * `includePasswords` decides whether the stored account ciphertext travels (it never leaves otherwise).
 */
function shapeData(db, selection, { includePasswords }) {
  const picked = (key) => db[key].filter((row) => selection[key].has(row.id));
  const discrepancy = new Set();
  for (const row of picked('comparisonFields')) if (row.isDiscrepancy) discrepancy.add(row.returnRecordId);

  const data = {
    departments: picked('departments').map((r) => ({
      id: r.id, name: r.name, type: r.type, sortOrder: r.sortOrder, parentId: r.parentId,
    })),
    rooms: picked('rooms').map((r) => ({
      id: r.id, code: r.code, type: r.teamType, managerEmployeeId: r.managerEmployeeId,
    })),
    categories: picked('categories').map((r) => ({
      id: r.id, name: r.name, parentId: r.parentId, codePrefix: r.codePrefix, kind: r.kind, isActive: r.isActive,
    })),
    categoryFields: picked('categoryFields').map((r) => ({
      id: r.id, categoryId: r.categoryId, key: r.key, label: r.label, type: r.type, options: r.options,
      sortOrder: r.sortOrder, required: r.required, isSearchable: r.isSearchable, isIdentifier: r.isIdentifier,
    })),
    employees: picked('employees').map((r) => ({
      id: r.id, fullName: r.fullName, departmentTeamId: r.departmentTeamId, roomId: r.roomId,
      phoneContact: r.phoneContact, internalEmail: r.internalEmail, status: r.status, notes: r.notes,
    })),
    accounts: picked('accounts').map((r) => ({
      id: r.id,
      assetId: r.assetId,
      kind: r.kind,
      identifier: r.identifier,
      subcategory: r.subcategory,
      email: r.email,
      passwordEnc: includePasswords ? r.passwordEnc : null,
      isActive: r.isActive,
      isWhatsAppBackup: r.isWhatsAppBackup,
      // Only keep the link when the assignment itself is in the file — nothing may point outside it.
      currentAssignmentId: r.currentAssignmentId && selection.assignments.has(r.currentAssignmentId) ? r.currentAssignmentId : null,
      notes: r.notes,
    })),
    workIdentities: picked('workIdentities').map((r) => ({
      id: r.id, name: r.name, departmentTeamId: r.departmentTeamId, roomId: r.roomId, isActive: r.isActive, notes: r.notes,
    })),
    assets: picked('assets').map((r) => ({
      id: r.id, code: r.code, categoryId: r.categoryId, name: r.name, serialNumber: r.serialNumber, qty: r.qty,
      condition: r.condition, status: r.status, roomId: r.roomId, notes: r.notes, currentHolderEmployeeId: r.currentHolderEmployeeId,
    })),
    customValues: picked('customValues').map((r) => ({ id: r.id, assetId: r.assetId, fieldId: r.fieldId, value: r.value })),
    phoneDetails: picked('phoneDetails').map((r) => ({
      id: r.id, assetId: r.assetId, imei: r.imei, make: r.make, model: r.model, color: r.color, storage: r.storage,
      carrier: r.carrier, operatingSystem: r.operatingSystem, appBinary: r.appBinary,
    })),
    phoneAssignmentDetails: picked('phoneAssignmentDetails').map((r) => ({
      id: r.id,
      assignmentId: r.assignmentId,
      sim1Number: r.sim1Number,
      sim1AssetId: r.sim1AssetId,
      wa1Business: r.wa1Business,
      wa1PhoneNumber: r.wa1PhoneNumber,
      wa1BackupEmail: r.wa1BackupEmail,
      wa1BackupDate: r.wa1BackupDate,
      wa1BackupUsedGB: r.wa1BackupUsedGB,
      wa1BackupTotalGB: r.wa1BackupTotalGB,
      wa1ChatNormalCount: r.wa1ChatNormalCount,
      wa1ChatArchivedCount: r.wa1ChatArchivedCount,
      wa1AppVariant: r.wa1AppVariant,
      sim2Number: r.sim2Number,
      sim2AssetId: r.sim2AssetId,
      wa2Business: r.wa2Business,
      wa2PhoneNumber: r.wa2PhoneNumber,
      wa2BackupEmail: r.wa2BackupEmail,
      wa2BackupDate: r.wa2BackupDate,
      wa2BackupUsedGB: r.wa2BackupUsedGB,
      wa2BackupTotalGB: r.wa2BackupTotalGB,
      wa2ChatNormalCount: r.wa2ChatNormalCount,
      wa2ChatArchivedCount: r.wa2ChatArchivedCount,
      wa2AppVariant: r.wa2AppVariant,
      bitrixAccountId: r.bitrixAccountId,
      chargerCableAssetId: r.chargerCableAssetId,
      chargerAdapterAssetId: r.chargerAdapterAssetId,
      notes: r.notes,
    })),
    assignments: picked('assignments').map((r) => ({
      id: r.id, assignmentCode: r.assignmentCode, type: r.type, status: r.status, employeeId: r.employeeId,
      workIdentityId: r.workIdentityId, assetId: r.assetId, assignedAt: r.assignedAt, expectedReturnAt: r.expectedReturnAt,
      returnedAt: r.returnedAt, notes: r.notes,
    })),
    assignmentItems: picked('assignmentItems').map((r) => ({
      id: r.id, assignmentId: r.assignmentId, assetId: r.assetId, role: r.role,
      conditionAtHandover: r.conditionAtHandover, returnCondition: r.returnCondition, isActive: r.isActive,
    })),
    returnRecords: picked('returnRecords').map((r) => ({
      id: r.id, assignmentId: r.assignmentId, returnedAt: r.returnedAt, returnedById: r.returnedById,
      returnCondition: r.returnCondition, returnNotes: r.returnNotes, hasDiscrepancies: discrepancy.has(r.id),
    })),
    comparisonFields: picked('comparisonFields').map((r) => ({
      id: r.id, returnRecordId: r.returnRecordId, fieldKey: r.fieldKey, label: r.label,
      valueAtHandover: r.valueAtHandover, valueAtReturn: r.valueAtReturn, isDiscrepancy: r.isDiscrepancy, severity: r.severity,
    })),
    timelineEntries: picked('timelineEntries').map((r) => ({
      id: r.id, assignmentId: r.assignmentId, assetId: r.assetId, employeeId: r.employeeId,
      workIdentityId: r.workIdentityId, eventType: r.eventType, createdAt: r.createdAt, createdById: r.createdById,
      snapshot: r.snapshot,
    })),
    photos: picked('photos').map((r) => ({
      id: r.id, assetId: r.assetId, assignmentId: r.assignmentId, accountId: r.accountId, type: r.type,
      context: r.context, fileName: r.fileName, path: r.path, mimeType: r.mimeType, sizeBytes: r.sizeBytes,
      createdAt: r.createdAt,
    })),
  };
  return jsonSafe(data);
}

/* ───────────────────────────── the export ───────────────────────────── */

const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** photos/<photoId>.<ext> — the extension of the stored file, falling back to the mime type. */
function photoEntryName(photo) {
  const fromPath = path.extname(photo.path).slice(1).toLowerCase();
  const ext = /^[a-z0-9]{1,5}$/.test(fromPath) ? fromPath : MIME_EXT[photo.mimeType] ?? 'bin';
  return `photos/${photo.id}.${ext}`;
}

/**
 * Build the whole backup: select, shape, read the photo files, then ZIP it.
 *
 * A photo whose file is missing from UPLOAD_DIR (or whose stored path escapes it) never aborts the export —
 * the row stays in data.json and the file is simply not in the ZIP; `counts.missingPhotos` says how many.
 * A restore that finds a photo row without a file has to skip that image, not fail.
 */
async function buildBackup({ scope, includePhotos, includePasswords }) {
  const db = await loadDataset();
  assertScopeIdsExist(db, scope);
  const selection = computeSelection(db, scope);
  const data = shapeData(db, selection, { includePasswords });

  const entries = [];
  let photoFiles = 0;
  let missingPhotos = 0;
  if (includePhotos) {
    for (const photo of data.photos) {
      try {
        const bytes = await fs.promises.readFile(resolveStored(photo.path));
        entries.push({ name: photoEntryName(photo), data: bytes });
        photoFiles += 1;
      } catch {
        missingPhotos += 1;
      }
    }
  }

  const counts = {};
  for (const [key] of ENTITIES) counts[key] = data[key].length;
  counts.photoFiles = photoFiles;
  counts.missingPhotos = missingPhotos;

  const manifest = {
    format: 1,
    app: 'handovers-sys',
    exportedAt: new Date().toISOString(),
    scope,
    includesPhotos: !!includePhotos,
    includesPasswords: !!includePasswords,
    counts,
  };
  const zip = buildZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    { name: 'data.json', data: Buffer.from(JSON.stringify(data, null, 2), 'utf8') },
    ...entries,
  ]);
  return { zip, manifest };
}

module.exports = {
  // envelope
  MAGIC, deriveKey, encryptedLength, encryptBackup, createExportStream, decryptBackup,
  // zip
  buildZip, readZip, crc32,
  // export
  loadDataset, computeSelection, shapeData, buildBackup, jsonSafe,
  // constants the sibling cards reuse
  ENTITIES,
};
