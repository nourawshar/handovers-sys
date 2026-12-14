'use strict';
/**
 * Phase 26 — card BE-26A: import handovers from the approved assignment proposal.
 *
 * The owner approved the proposal workbook the reviewer built from his own data
 * (`proposal.xlsx` — sheets Summary / Proposal / Accessories / Conflicts / No holder). This service turns
 * that workbook into DRAFT handovers; nothing here ever activates an assignment or rewrites an asset.
 *
 *   Proposal     row 1 = headers. Kind (PHONE|ASSET), Asset code, Employee (real name), Work name — the
 *                approved file names that column "Seat (work name)" — Department, Room, Condition, Notes.
 *                The approved file also carries Category, Name, Seat chosen by, IMEI, Serial and
 *                Matched on: a human reads them to review the file, the import writes none of them, so
 *                they are recognised and skipped, never reported as "ignored" (to the owner that word
 *                reads like his own data is being dropped).
 *   Accessories  row 1 = headers. Asset code, Employee, Attach to (phone code) — the approved file also
 *                has Category, Name, Room, "For phone (from note)" and Notes. Category, Name and "For
 *                phone (from note)" are review aids; the note is never used to bind an accessory.
 *
 * Columns are matched BY HEADER NAME, never by position, so a sheet with the card's eight columns and the
 * owner's fourteen both work, and a re-ordered sheet cannot silently move a value into the wrong field.
 * Each sheet is compared only against its OWN column set, so a header that belongs to the other sheet is
 * a genuine surprise there. Anything genuinely unknown is reported once, never written.
 *
 * `preview()` validates EVERY line and answers per line — an invalid row is a row status, never a 500.
 * `applyProposal()` re-validates the same file and refuses the WHOLE file when any line has an error
 * (all-or-nothing); otherwise it creates one DRAFT per proposed handover in a single transaction.
 *
 * Draft semantics are the app's own (`assignment.service.createDraft`): status DRAFT, no assignedAt, the
 * primary asset reserved through an active AssignmentItem, and the asset itself left AVAILABLE and
 * unheld. Activation stays a deliberate, separate action.
 *
 * ── The seat (work identity) rules this import enforces ──────────────────────────────────────────────
 * A handover is recorded under a SEAT, and a seat is never borrowed (Phase 26 follow-up):
 *
 *   - a PHONE line is looked up by its Work name; a seat a live (DRAFT or ACTIVE) handover gives to a
 *     DIFFERENT employee is refused with `seatBelongsToAnotherEmployee`, and a PHONE line with no Work
 *     name is refused with `workNameRequired` (the receipt prints the seat). A seat that does not exist
 *     yet is created for the line's own employee — their room and department — in the apply transaction;
 *   - a non-PHONE line keeps a seat only when its employee is in the Call Center department and that seat
 *     already exists (and is not someone else's); otherwise it carries `workIdentityId: null`. A laptop
 *     is not handed over "as a seat".
 *
 * The schema has no WorkIdentity→Employee column, so "belongs to" is judged by the only ownership
 * evidence it keeps: a live assignment on the seat, plus the claims of the earlier lines of this same
 * file. The seat name is never treated as a hint that any seat of that name will do.
 */

const ExcelJS = require('exceljs');
const prisma = require('../db');
const { badRequest, keyed } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const svc = require('./assignment.service');

/* ───────────────────────────── the workbook ───────────────────────────── */

/** "PK\x03\x04" — an .xlsx is a ZIP (same sniff as the asset import). */
const XLSX_MAGIC = 0x504b0304;

const PROPOSAL_SHEET = 'proposal';
const ACCESSORIES_SHEET = 'accessories';

/**
 * The Proposal sheet's columns. `aliases` are the header spellings accepted for a key, normalized through
 * `normHeader()` (case, collapsed spaces, underscores as spaces, trailing "*" dropped).
 * `Asset code`, `Kind` and `Employee` are required: without them no handover can be described.
 */
const PROPOSAL_COLUMNS = [
  { key: 'kind', label: 'Kind', required: true, aliases: ['kind', 'type', 'handover kind'] },
  { key: 'assetCode', label: 'Asset code', required: true, aliases: ['asset code', 'asset', 'code', 'asset no'] },
  {
    key: 'employee',
    label: 'Employee (real name)',
    required: true,
    aliases: ['employee (real name)', 'employee', 'employee name', 'real name', 'full name'],
  },
  {
    key: 'workName',
    label: 'Work name',
    // "Seat (work name)" is what the approved proposal calls this column; "Seat" alone is the short form.
    aliases: ['work name', 'workname', 'seat', 'seat name', 'seat (work name)', 'work identity', 'work identity name'],
  },
  { key: 'department', label: 'Department', aliases: ['department', 'dept', 'department team', 'team'] },
  { key: 'room', label: 'Room', aliases: ['room', 'room code'] },
  { key: 'condition', label: 'Condition', aliases: ['condition', 'handover condition', 'state'] },
  { key: 'notes', label: 'Notes', aliases: ['notes', 'note', 'comment', 'comments'] },
];

/**
 * The Accessories sheet's columns. Only the asset code is required; `Attach to` names the phone the
 * accessory belongs to. "For phone (from note)" is deliberately NOT an alias: it is the owner's free-text
 * note, not a code, and attaching by it would bind an accessory to a phone nobody chose.
 */
const ACCESSORY_COLUMNS = [
  { key: 'assetCode', label: 'Asset code', required: true, aliases: ['asset code', 'asset', 'code', 'asset no'] },
  { key: 'employee', label: 'Employee', aliases: ['employee', 'employee (real name)', 'employee name', 'real name', 'full name'] },
  { key: 'workName', label: 'Work name', aliases: ['work name', 'workname', 'seat', 'seat name', 'work identity'] },
  { key: 'department', label: 'Department', aliases: ['department', 'dept', 'department team', 'team'] },
  { key: 'room', label: 'Room', aliases: ['room', 'room code'] },
  { key: 'condition', label: 'Condition', aliases: ['condition', 'handover condition', 'state'] },
  { key: 'attachTo', label: 'Attach to (phone code)', aliases: ['attach to (phone code)', 'attach to', 'attach to phone', 'attach to phone code', 'phone code'] },
  { key: 'notes', label: 'Notes', aliases: ['notes', 'note', 'comment', 'comments'] },
];

/**
 * Headers each sheet carries ON PURPOSE that this import does not read — the reviewer's own review aids.
 * `Category` / `Name` save a human from looking the asset up, `Seat chosen by` says which rule picked the
 * seat, `Matched on` says how the row was matched, `IMEI` / `Serial` identify the device beside its code.
 * They are recognised and skipped: never a missing column, never an "ignored columns" entry (to a
 * non-technical owner that reads as if his data were being dropped).
 *
 * The lists are per sheet and never merged. "For phone (from note)" is an Accessories header: seeing it on
 * the Proposal sheet is a real surprise there and stays reported.
 */
const PROPOSAL_REVIEW_COLUMNS = ['Category', 'Name', 'Seat chosen by', 'Matched on', 'IMEI', 'Serial'];
const ACCESSORY_REVIEW_COLUMNS = ['Category', 'Name', 'For phone (from note)'];

/* ───────────────────────────── small helpers ───────────────────────────── */

/** Trimmed, whitespace-collapsed text. */
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Header comparison key: `norm()` + underscores read as spaces + lowercase + trailing "*" dropped. */
const normHeader = (v) => norm(String(v ?? '').replace(/_/g, ' ').replace(/\*+\s*$/, '')).toLowerCase();

/**
 * Asset / assignment codes as they are compared: the export wraps codes in invisible bidi isolates
 * (LRI/PDI/LRM/RLM), and the approved proposal carries those marks forward. They are invisible, so a code
 * copied from the file would otherwise "not exist".
 */
const cleanCode = (v) => norm(v).replace(/[\u2066\u2067\u2068\u2069\u200e\u200f]/g, '');

/** Case/space-insensitive key for an employee or department NAME. */
const fold = (v) => norm(v).toLowerCase();

/** A name-folding key that also folds the Turkish and Arabic letters the owner's sheets mix:
 *  "ŞÜKRAN" and "sukran" are the same person, "أحمد" and "احمد" too. */
const foldName = (v) =>
  norm(v)
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/i̇/g, 'i')
    .replace(/ş/g, 's')
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ö/g, 'o')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Raw cell value: rich text flattened, formula → result, hyperlink → text (same rule as the asset import). */
function cellRaw(cell) {
  const v = cell?.value;
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text ?? '').join('');
    if (v.result !== undefined && v.result !== null) return v.result;
    if (typeof v.text === 'string') return v.text;
    return null; // error cells / shapes
  }
  return v;
}

/** Cell as text; a real Date cell reads as YYYY-MM-DD. */
function cellText(cell) {
  const v = cellRaw(cell);
  if (v === null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return norm(typeof v === 'number' ? String(v) : v);
}

const pad2 = (n) => String(n).padStart(2, '0');
/** YYYY-MM-DD in UTC — the date the assignment note records as its source. */
const isoDate = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;

/** "Imported 2026-12-14 from assignment proposal, line 2" — the note every imported draft carries. */
const sourceNote = (line, now = new Date()) => `Imported ${isoDate(now)} from assignment proposal, line ${line}`;

/* ───────────────────────────── reading the sheets ───────────────────────────── */

/** Parse the buffer into a workbook, refusing anything that is not a readable .xlsx with the import's keys. */
async function openWorkbook(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.readUInt32BE(0) !== XLSX_MAGIC) throw keyed.badRequest(K.importNotXlsx);
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw keyed.badRequest(K.importUnreadable);
  }
  return wb;
}

/** A sheet by name, case-insensitively ("Proposal", "proposal ", "PROPOSAL"). */
const findSheet = (wb, name) => wb.worksheets.find((ws) => normHeader(ws.name) === name) ?? null;

/**
 * The same header spelled twice (`Category`, `CATEGORY`) is one entry, keeping the first spelling the
 * sheet used — one complaint per column, not one per sheet that happens to carry it.
 */
function uniqueHeaders(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const key = normHeader(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out;
}

/**
 * Map header cells → column keys. A review column (`reviewColumns`, this sheet's own list) is recognised
 * and skipped; anything else the sheet has no column for is reported once as ignored, a repeated column is
 * refused, and a missing required column names itself.
 * @returns {{ byCol: Map<number, string>, matched: string[], ignored: string[] }}
 */
function mapHeaders(sheet, columns, reviewColumns = []) {
  const aliasToKey = new Map();
  for (const col of columns) for (const alias of col.aliases) aliasToKey.set(normHeader(alias), col.key);
  const review = new Set(reviewColumns.map(normHeader));

  const byCol = new Map();
  const matched = [];
  const ignored = [];
  const seen = new Set();
  const headerRow = sheet.getRow(1);

  for (let i = 1; i <= headerRow.cellCount; i += 1) {
    const raw = cellText(headerRow.getCell(i));
    if (!raw) continue;
    const header = normHeader(raw);
    const key = aliasToKey.get(header);
    if (!key) {
      if (!review.has(header)) ignored.push(raw);
      continue;
    }
    if (seen.has(key)) {
      const params = { column: raw };
      throw keyed.badRequest(K.importDuplicateColumn, params, [
        { path: 'headers', message: errorText(K.importDuplicateColumnDetail, params), key: K.importDuplicateColumnDetail, params },
      ]);
    }
    seen.add(key);
    byCol.set(i, key);
    matched.push(raw);
  }

  const missing = columns.filter((c) => c.required && !seen.has(c.key));
  if (missing.length) {
    const params = { columns: missing.map((c) => c.label).join(', ') };
    throw keyed.badRequest(K.importMissingColumns, params, [{ path: 'headers', message: errorText(K.importMissingColumns, params), key: K.importMissingColumns, params }]);
  }
  return { byCol, matched, ignored: uniqueHeaders(ignored) };
}

/** Every non-empty row of a sheet as `{ line, cells }` — `line` is the sheet's row number, the number the
 *  preview and the assignment note quote ("line 2" is the first data row of a headed sheet). */
function readRows(sheet, columns, reviewColumns = []) {
  const { byCol, matched, ignored } = mapHeaders(sheet, columns, reviewColumns);
  const rows = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const cells = {};
    let hasText = false;
    for (const [col, key] of byCol) {
      const text = cellText(row.getCell(col));
      cells[key] = text;
      if (text) hasText = true;
    }
    if (!hasText) continue; // a formatted-but-empty row is not a line
    rows.push({ line: r, cells });
  }
  return { rows, matched, ignored };
}

/* ───────────────────────────── the database facts one run needs ───────────────────────────── */

/**
 * Everything the validation compares against, read once (the approved file has ~780 assets and ~410
 * accessories — one query each, no per-row round trips).
 */
async function loadContext() {
  const [assets, activeItems, employees, departments, rooms, seats, liveSeatUses] = await Promise.all([
    prisma.asset.findMany({
      select: {
        id: true,
        code: true,
        name: true,
        status: true,
        condition: true,
        currentHolderEmployeeId: true,
        category: { select: { name: true, parent: { select: { name: true } } } },
      },
    }),
    // The partial unique index allows ONE active item per asset, so every asset has at most one holder.
    prisma.assignmentItem.findMany({ where: { isActive: true }, select: { assetId: true, assignment: { select: { assignmentCode: true, status: true } } } }),
    prisma.employee.findMany({
      select: {
        id: true,
        fullName: true,
        departmentTeamId: true,
        departmentTeam: { select: { name: true, type: true } },
        room: { select: { id: true, code: true } },
      },
    }),
    prisma.departmentTeam.findMany({ select: { id: true, name: true } }),
    prisma.room.findMany({ select: { id: true, code: true } }),
    // Every seat once — a line is matched to one by name (and its room), never through a per-row query.
    prisma.workIdentity.findMany({ select: { id: true, name: true, roomId: true, departmentTeamId: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
    // The only ownership evidence the schema keeps: who a seat is handed to right now. A live handover
    // (DRAFT reserves, ACTIVE holds) means the seat is that employee's — it is never lent to a second one.
    prisma.assignment.findMany({
      where: { workIdentityId: { not: null }, status: { in: ['DRAFT', 'ACTIVE'] } },
      select: {
        workIdentityId: true,
        employeeId: true,
        assignmentCode: true,
        status: true,
        employee: { select: { fullName: true } },
      },
    }),
  ]);

  const ctx = {
    assetByCode: new Map(assets.map((a) => [fold(a.code), a])),
    holderByAsset: new Map(activeItems.map((i) => [i.assetId, i.assignment])),
    employeesByName: new Map(),
    employeesById: new Map(employees.map((e) => [e.id, e])),
    departmentByName: new Map(departments.map((d) => [foldName(d.name), d])),
    roomByCode: new Map(rooms.map((r) => [foldName(r.code), r])),
    /** folded seat name → the seats that carry it (the same name may sit in more than one room). */
    seatsByName: new Map(),
    /** seat id → the live handover that gives the seat to an employee ({ employeeId, employeeName, assignmentCode }). */
    seatHolders: new Map(),
    /** seat key (`id:<seatId>` / `new:<folded name>`) → the line of THIS file that claimed it first. */
    seatClaims: new Map(),
    /** folded seat name → a seat this file will create in the apply transaction (created once, never twice). */
    newSeats: new Map(),
    /** code → line, filled while the rows are validated: one file may not list an asset twice. */
    codesSeen: new Map(),
  };
  for (const e of employees) {
    const key = foldName(e.fullName);
    const list = ctx.employeesByName.get(key);
    if (list) list.push(e);
    else ctx.employeesByName.set(key, [e]);
  }
  for (const seat of seats) {
    const key = foldName(seat.name);
    const list = ctx.seatsByName.get(key);
    if (list) list.push(seat);
    else ctx.seatsByName.set(key, [seat]);
  }
  for (const use of liveSeatUses) {
    // One seat, one live handover in practice; an ACTIVE handover outranks a DRAFT if both ever exist.
    const held = ctx.seatHolders.get(use.workIdentityId);
    if (held && !(held.status === 'DRAFT' && use.status === 'ACTIVE')) continue;
    ctx.seatHolders.set(use.workIdentityId, {
      employeeId: use.employeeId,
      employeeName: use.employee?.fullName ?? null,
      assignmentCode: use.assignmentCode ?? null,
      status: use.status,
    });
  }
  return ctx;
}

/**
 * The employee a line names. The file's "Employee (real name)" is tried first, then its "Work name" (the
 * owner's sheets use both spellings for one person). When the same name exists in several departments the
 * row's own Department picks the right one; otherwise the first match is used (the list is ordered by name,
 * so the choice is deterministic).
 */
function resolveEmployee(ctx, employeeName, workName, department) {
  const dept = ctx.departmentByName.get(foldName(department));
  for (const candidate of [...new Set([norm(employeeName), norm(workName)].filter(Boolean))]) {
    const hits = ctx.employeesByName.get(foldName(candidate));
    if (!hits?.length) continue;
    return hits.find((e) => dept && e.departmentTeamId === dept.id) ?? hits[0];
  }
  return null;
}

/** True when the asset's category — or the parent it inherits from — is called "Phones" (the phone path's rule). */
function isPhoneAsset(asset) {
  return [asset.category?.name, asset.category?.parent?.name].some((n) => fold(n) === 'phones');
}

/** The category name as the error sentence reads it: "kind says PHONE but the asset is a Computer". */
const SINGULAR = {
  phones: 'Phone',
  computers: 'Computer',
  laptops: 'Laptop',
  printers: 'Printer',
  monitors: 'Monitor',
  mouse: 'Mouse',
  keyboards: 'Keyboard',
  headphones: 'Headphone',
  networking: 'Networking device',
  chargers: 'Charger',
  'sim cards': 'SIM Card',
  'charger cables': 'Charger cable',
  'charger adapters': 'Charger adapter',
};
const categoryLabel = (asset) => {
  const name = asset.category?.name ?? 'other category';
  return SINGULAR[foldName(name)] ?? name;
};

/** Asset category → the AssignmentType a generic draft is created with (PHONE is handled separately). */
const TYPE_BY_CATEGORY = {
  phones: 'PHONE',
  laptops: 'LAPTOP',
  printers: 'PRINTER',
  'sim cards': 'SIM',
  sim: 'SIM',
  computers: 'COMPUTERS',
  monitors: 'MONITORS',
  mouse: 'MOUSE',
  keyboards: 'KEYBOARDS',
  headphones: 'HEADPHONES',
};
const typeForCategory = (asset) => TYPE_BY_CATEGORY[foldName(asset?.category?.name ?? '')] ?? 'GENERAL';

/** The row's condition; blank = GOOD (the card's default), an unknown word is a warning, never a refusal. */
function readCondition(value, entry) {
  const raw = norm(value).toUpperCase().replace(/\s+/g, '_');
  if (!raw) return 'GOOD';
  if (svc.CONDITIONS.includes(raw)) return raw;
  entry.warnings.push({
    code: 'conditionUnknown',
    message: `condition "${norm(value)}" is not a known condition (${svc.CONDITIONS.join(', ')}) — using GOOD`,
  });
  return 'GOOD';
}

/* ───────────────────────────── the seat (work identity) ───────────────────────────── */

/**
 * Among the seats that carry one name, the one the line means: the row's own room first, then a seat with
 * no room yet, then the first (deterministic — the list comes from one ordered query).
 */
function pickSeat(seats, roomId) {
  if (!seats.length) return null;
  if (roomId) {
    const inRoom = seats.find((s) => s.roomId === roomId);
    if (inRoom) return inRoom;
  }
  return seats.find((s) => !s.roomId) ?? seats[0];
}

/** The department a seat created for this line is filed under: the line's Department when the file knows
 *  it, else the employee's own (the phone wizard's rule). */
function seatDepartmentId(ctx, entry, employee) {
  const byName = ctx.departmentByName.get(foldName(entry.department));
  return byName?.id ?? employee?.departmentTeamId ?? null;
}

/**
 * Give the line the seat it may carry — or refuse it. Nothing is written here; a brand-new seat is PLANNED
 * and created in the apply transaction, so a refused file leaves no seat behind either.
 *
 * The card's two rules (see the header):
 *   - `phone` (Kind=PHONE): the Work name is the seat, and it is required — an empty one is
 *     `workNameRequired`. The seat is looked up by name; one that a live handover (or an earlier line of
 *     this file) gives to a DIFFERENT employee is `seatBelongsToAnotherEmployee`, never reused. A seat
 *     that does not exist is created for this line's own employee (room + department).
 *   - anything else: a seat is kept only for a Call Center employee whose seat already exists and is not
 *     someone else's. The line never creates a seat; otherwise it carries none at all.
 *
 * `entry.seat` is `{ id, name }` for an existing seat, `{ id: null, name, planned: true }` for one this file
 * will create, or null. Callers write `workIdentityId` from it.
 */
function assignSeat(entry, ctx, phone) {
  entry.seat = null;
  const employee = entry.employeeId ? ctx.employeesById.get(entry.employeeId) : null;
  if (!employee) return; // the row already carries "employee not found" — there is no seat to decide

  if (!phone && employee.departmentTeam?.type !== 'CALLCENTER') {
    // Rule 2: a non-Call-Center ASSET line carries no work identity, whatever its Work name says.
    return;
  }

  const name = norm(entry.workName);
  if (!name) {
    if (phone) {
      entry.errors.push({
        code: 'workNameRequired',
        message: 'a PHONE row must name its seat in Work name — the handover receipt prints it',
      });
    }
    return;
  }

  const roomId = ctx.roomByCode.get(foldName(entry.room))?.id ?? employee.room?.id ?? null;
  const seat = pickSeat(ctx.seatsByName.get(foldName(name)) ?? [], roomId);
  const key = seat ? `id:${seat.id}` : `new:${foldName(name)}`;
  const held = seat ? ctx.seatHolders.get(seat.id) ?? null : null;
  const claimed = held ?? ctx.seatClaims.get(key) ?? null;

  if (claimed && claimed.employeeId !== entry.employeeId) {
    if (phone) {
      entry.errors.push({
        code: 'seatBelongsToAnotherEmployee',
        message: `the seat "${name}" belongs to another employee (${claimed.employeeName ?? 'unknown'}) — a work identity is never borrowed`,
      });
    }
    return; // an ASSET line carries no seat rather than someone else's
  }

  if (seat) {
    entry.seat = { id: seat.id, name: seat.name };
    // A line that already fails does not claim anything — a broken row must not block a colleague's line.
    if (!entry.errors.length) ctx.seatClaims.set(key, { employeeId: entry.employeeId, employeeName: entry.employeeName, line: entry.line });
    return;
  }

  if (!phone) {
    // An ASSET line never creates a seat — it may ride one this same file is creating for ITS employee
    // (the phone line above it), never one that does not exist.
    const planned = ctx.newSeats.get(foldName(name));
    if (planned && planned.employeeId === entry.employeeId) entry.seat = { id: null, name, planned: true };
    return;
  }

  // A new seat, created in the apply transaction for this line's own employee — never shared.
  const plan = ctx.newSeats.get(foldName(name)) ?? {
    name,
    roomId,
    departmentTeamId: seatDepartmentId(ctx, entry, employee),
    employeeId: entry.employeeId,
    employeeName: entry.employeeName,
    line: entry.line,
  };
  ctx.newSeats.set(foldName(name), plan);
  if (!entry.errors.length) ctx.seatClaims.set(key, plan);
  entry.seat = { id: null, name, planned: true };
}

/* ───────────────────────────── per-line validation ───────────────────────────── */

/**
 * One Proposal line. Every failure is a row-level `errors[]` entry with a stable `code` and an English
 * `message`, so the preview shows all of them at once and a client can translate later.
 */
function validateProposalRow({ line, cells }, ctx) {
  const errors = [];
  const warnings = [];
  const entry = {
    line,
    sheet: 'Proposal',
    kind: norm(cells.kind).toUpperCase() || null,
    assetCode: cleanCode(cells.assetCode) || null,
    assetId: null,
    assetName: null,
    category: null,
    employee: norm(cells.employee) || null,
    employeeId: null,
    employeeName: null,
    workName: norm(cells.workName) || null,
    department: norm(cells.department) || null,
    room: norm(cells.room) || null,
    condition: null,
    notes: norm(cells.notes) || null,
    /** the work identity the line may carry: { id, name } | { id:null, name, planned } | null (see assignSeat) */
    seat: null,
    status: 'ready',
    errors,
    warnings,
  };
  const err = (code, message) => errors.push({ code, message });

  // ── kind
  if (!entry.kind) err('kindMissing', 'kind is missing — write PHONE or ASSET');
  else if (entry.kind !== 'PHONE' && entry.kind !== 'ASSET') err('kindInvalid', `kind must be PHONE or ASSET (got "${norm(cells.kind)}")`);

  // ── the asset
  if (!entry.assetCode) {
    err('assetCodeMissing', 'asset code is missing');
  } else if (ctx.codesSeen.has(fold(entry.assetCode))) {
    err('duplicateInFile', 'listed twice in this file');
  } else {
    ctx.codesSeen.set(fold(entry.assetCode), line);
    const asset = ctx.assetByCode.get(fold(entry.assetCode));
    if (!asset) {
      err('assetNotFound', 'asset not found');
    } else {
      entry.assetId = asset.id;
      entry.assetName = asset.name;
      entry.category = asset.category?.name ?? null;
      const held = ctx.holderByAsset.get(asset.id);
      if (asset.status === 'DISPOSED') err('assetArchived', 'asset is archived');
      else if (held?.status === 'DRAFT') err('alreadyInDraft', `already in a draft (${held.assignmentCode})`);
      else if (held) err('alreadyHandedOver', `already handed over (${held.assignmentCode})`);
      else if (asset.status !== 'AVAILABLE') err('assetNotAvailable', `asset is not available (status ${asset.status})`);
      else if (asset.currentHolderEmployeeId) err('assetHeld', 'asset is still held by an employee');

      // ── kind vs the asset's category
      if (entry.kind === 'PHONE' && !isPhoneAsset(asset))
        err('kindNotPhone', `kind says PHONE but the asset is a ${categoryLabel(asset)}`);
      if (entry.kind === 'ASSET' && isPhoneAsset(asset)) err('phoneKindRequired', 'phone rows must use Kind=PHONE');
    }
  }

  // ── the employee (real name first, then the work name)
  const person = resolveEmployee(ctx, entry.employee, entry.workName, entry.department);
  if (!person) err('employeeNotFound', 'employee not found');
  else {
    entry.employeeId = person.id;
    entry.employeeName = person.fullName;
  }

  // ── the seat: a PHONE handover always has one and never borrows it (see assignSeat)
  assignSeat(entry, ctx, entry.kind === 'PHONE');

  entry.condition = readCondition(cells.condition, entry);
  entry.status = errors.length ? 'error' : warnings.length ? 'warning' : 'ready';
  return entry;
}

/**
 * One Accessories line. An accessory is not a handover of its own when its `Attach to` names a phone that
 * this file hands over — it becomes an item of that phone's draft. Whether the target is usable is decided
 * in `wireAccessories()`, once every Proposal line has a status.
 */
function validateAccessoryRow({ line, cells }, ctx) {
  const errors = [];
  const warnings = [];
  const entry = {
    line,
    sheet: 'Accessories',
    assetCode: cleanCode(cells.assetCode) || null,
    assetId: null,
    assetName: null,
    category: null,
    employee: norm(cells.employee) || null,
    employeeId: null,
    employeeName: null,
    workName: norm(cells.workName) || null,
    department: norm(cells.department) || null,
    room: norm(cells.room) || null,
    condition: null,
    attachTo: cleanCode(cells.attachTo) || null,
    attachedToPhone: null,
    becomesOwnRow: false,
    notes: norm(cells.notes) || null,
    /** the work identity the line may carry once it is known whether it becomes its own handover (assignSeat) */
    seat: null,
    status: 'ready',
    errors,
    warnings,
  };
  const err = (code, message) => errors.push({ code, message });

  if (!entry.assetCode) {
    err('assetCodeMissing', 'asset code is missing');
  } else if (ctx.codesSeen.has(fold(entry.assetCode))) {
    err('duplicateInFile', 'listed twice in this file');
  } else {
    ctx.codesSeen.set(fold(entry.assetCode), line);
    const asset = ctx.assetByCode.get(fold(entry.assetCode));
    if (!asset) {
      err('assetNotFound', 'asset not found');
    } else {
      entry.assetId = asset.id;
      entry.assetName = asset.name;
      entry.category = asset.category?.name ?? null;
      const held = ctx.holderByAsset.get(asset.id);
      if (asset.status === 'DISPOSED') err('assetArchived', 'asset is archived');
      else if (held?.status === 'DRAFT') err('alreadyInDraft', `already in a draft (${held.assignmentCode})`);
      else if (held) err('alreadyHandedOver', `already handed over (${held.assignmentCode})`);
      else if (asset.status !== 'AVAILABLE') err('assetNotAvailable', `asset is not available (status ${asset.status})`);
      else if (asset.currentHolderEmployeeId) err('assetHeld', 'asset is still held by an employee');
    }
  }

  // The employee is optional on this sheet: an attached accessory inherits the phone's employee.
  const person = resolveEmployee(ctx, entry.employee, entry.workName, entry.department);
  if (person) {
    entry.employeeId = person.id;
    entry.employeeName = person.fullName;
  }

  entry.condition = readCondition(cells.condition, entry);
  return entry; // status is set by wireAccessories() — the attach decision is still open
}

/**
 * Decide what every accessory becomes, now that the Proposal lines have statuses:
 *   - `Attach to` names a phone this file hands over (a PHONE line with no error) → an item of that draft;
 *   - anything else (empty, a code that is not in the file, an ASSET line, a broken phone line) → the
 *     accessory becomes its own ASSET handover; a dangling `Attach to` is a WARNING, exactly as the card
 *     says, because the accessory itself is fine.
 */
function wireAccessories(rows, accessories, ctx) {
  for (const acc of accessories) {
    const target = acc.attachTo ? rows.find((r) => r.assetCode && fold(r.assetCode) === fold(acc.attachTo)) : null;
    const usable = target && target.kind === 'PHONE' && target.status !== 'error' && !target.errors.length;

    if (usable) {
      acc.attachedToPhone = target.assetCode;
      if (!acc.employeeId) {
        // Inherit the phone's employee — the accessory sheet's Employee column is optional.
        acc.employeeId = target.employeeId;
        acc.employeeName = target.employeeName;
        if (!acc.employee) acc.employee = target.employee;
      } else if (target.employeeId && acc.employeeId !== target.employeeId) {
        acc.warnings.push({
          code: 'attachEmployeeDiffers',
          message: `employee "${acc.employeeName}" differs from the phone's employee "${target.employeeName}" — the accessory is handed over to the phone's employee`,
        });
      }
      if (!acc.employeeId) acc.errors.push({ code: 'employeeNotFound', message: 'employee not found' }); // the phone line itself is broken
      acc.becomesOwnRow = false;
    } else {
      acc.becomesOwnRow = true;
      if (acc.attachTo) {
        acc.warnings.push({
          code: 'attachTargetMissing',
          message: `attaches to ${acc.attachTo}, which is not a phone handover in this file — the accessory becomes its own ASSET handover`,
        });
        // The phone it was meant for still says whose it is, when it exists and knows.
        if (target && !acc.employeeId && target.employeeId) {
          acc.employeeId = target.employeeId;
          acc.employeeName = target.employeeName;
          if (!acc.employee) acc.employee = target.employee;
        }
      }
      if (!acc.employeeId) acc.errors.push({ code: 'employeeNotFound', message: 'employee not found' });
    }
    // Its own handover follows the line's kind: a phone accessory that became its own PHONE handover needs its
    // seat like any phone; anything else carries a seat only for a Call Center employee's existing seat. An
    // accessory that rides along as an item of a phone's draft carries none.
    if (acc.becomesOwnRow) {
      const asset = acc.assetCode ? ctx.assetByCode.get(fold(acc.assetCode)) : null;
      assignSeat(acc, ctx, Boolean(asset && isPhoneAsset(asset)));
    }
    acc.status = acc.errors.length ? 'error' : acc.warnings.length ? 'warning' : 'ready';
  }
}

/* ───────────────────────────── preview ───────────────────────────── */

/**
 * Validate the whole workbook. Never throws for a bad ROW — only for a file that cannot be read at all
 * (not an .xlsx, no Proposal sheet, a missing required column).
 *
 * The summary counts every LINE of the response (Proposal rows + Accessories lines):
 *   total = ready + warning + error
 * `ready` is a line that will be created with nothing to say; `warning` is a line that will be created
 * too (the preview explains what it could not honour); `error` is a line that blocks the whole apply.
 *
 * @returns {{ data: object, ctx: object }}
 */
async function analyze(buffer) {
  const wb = await openWorkbook(buffer);
  const proposalSheet = findSheet(wb, PROPOSAL_SHEET);
  if (!proposalSheet)
    throw badRequest('The workbook has no "Proposal" sheet — upload the approved assignment proposal', [
      { path: 'file', message: 'missing sheet "Proposal"' },
    ]);

  const ctx = await loadContext();
  const proposal = readRows(proposalSheet, PROPOSAL_COLUMNS, PROPOSAL_REVIEW_COLUMNS);
  const rows = proposal.rows.map((r) => validateProposalRow(r, ctx));

  const accessorySheet = findSheet(wb, ACCESSORIES_SHEET);
  const accessorySheetRows = accessorySheet
    ? readRows(accessorySheet, ACCESSORY_COLUMNS, ACCESSORY_REVIEW_COLUMNS)
    : { rows: [], matched: [], ignored: [] };
  const accessories = accessorySheetRows.rows.map((r) => validateAccessoryRow(r, ctx));
  wireAccessories(rows, accessories, ctx);

  // One list for the screen: each sheet was compared with its OWN columns, and a header both sheets lack
  // is still one thing to tell the owner, not two. Empty when nothing genuinely unexpected is left, so the
  // UI can hide the block entirely.
  const ignoredColumns = uniqueHeaders([...proposal.ignored, ...accessorySheetRows.ignored]);

  const all = [...rows, ...accessories];
  const summary = {
    total: all.length,
    ready: all.filter((e) => e.status === 'ready').length,
    warning: all.filter((e) => e.status === 'warning').length,
    error: all.filter((e) => e.status === 'error').length,
    phone: rows.filter((r) => r.kind === 'PHONE').length,
    asset: rows.filter((r) => r.kind === 'ASSET').length,
    accessories: accessories.length,
    attached: accessories.filter((a) => a.attachedToPhone).length,
  };

  return {
    ctx,
    data: {
      summary,
      rows,
      accessories,
      /**
       * Headers neither sheet's own column set knows (`Banana`): deduped across the two sheets and empty
       * when the file only carries the approved format — the screen hides the block then.
       */
      ignoredColumns,
      columns: {
        proposal: { matched: proposal.matched, ignored: proposal.ignored },
        accessories: { sheet: Boolean(accessorySheet), matched: accessorySheetRows.matched, ignored: accessorySheetRows.ignored },
      },
    },
  };
}

/** POST /assignments/import/preview — the per-line report; nothing is written. */
async function preview(buffer) {
  const { data } = await analyze(buffer);
  return data;
}

/* ───────────────────────────── apply ───────────────────────────── */

/**
 * The id of the seat a line's draft is recorded under. An existing seat was already resolved by validation;
 * a seat PLANNED there is created here — inside the apply transaction, once per seat (two lines of one file
 * may name the same new seat), so a refused import leaves no seat behind either.
 *
 * @param {Map<object, string>} cache planned seat → created seat id
 * @returns {Promise<string|null>}
 */
async function ensureSeat(tx, ctx, entry, cache) {
  if (!entry.seat) return null;
  if (entry.seat.id) return entry.seat.id;

  const plan = ctx.newSeats.get(foldName(entry.seat.name));
  if (!plan) return null;
  if (cache.has(plan)) return cache.get(plan);
  let seat;
  try {
    seat = await tx.workIdentity.create({
      data: { name: plan.name, roomId: plan.roomId ?? null, departmentTeamId: plan.departmentTeamId ?? null, isActive: true },
      select: { id: true },
    });
  } catch (e) {
    // The same seat was created between validation and this write (a concurrent import): reuse it, never
    // fail the whole file on a duplicate the file itself did not cause. Any other error is real.
    if (e.code !== 'P2002') throw e;
    seat = await tx.workIdentity.findFirst({ where: { name: plan.name, roomId: plan.roomId ?? null }, select: { id: true } });
    if (!seat) throw e;
  }
  cache.set(plan, seat.id);
  return seat.id;
}

/**
 * Create ONE DRAFT assignment with its reservation items. Same shape as `assignment.service.createDraft`
 * (unchecked scalar FKs, `status: DRAFT`, no assignedAt), extended with the phone detail a PHONE draft needs
 * before it can ever be activated and with the attached accessories as BUNDLED items.
 * Nothing here touches the assets themselves: a draft reserves, it does not hold.
 */
async function createDraft(tx, { entry, employeeId, workIdentityId, items, type, now, userId }) {
  const code = await svc.nextAssignmentCode(tx);
  const assignment = await tx.assignment.create({
    data: {
      assignmentCode: code,
      type,
      employeeId,
      workIdentityId: workIdentityId ?? null,
      assetId: entry.assetId,
      status: 'DRAFT',
      expectedReturnAt: null,
      notes: sourceNote(entry.line, now),
      createdById: userId,
    },
  });
  // A PHONE draft must carry its phoneDetail: `activate()` refuses a PHONE assignment without one.
  if (type === 'PHONE') await tx.phoneAssignmentDetail.create({ data: { assignmentId: assignment.id } });
  await tx.assignmentItem.createMany({
    data: items.map((item) => ({ ...item, assignmentId: assignment.id, isActive: true })),
  });
  return assignment;
}

/**
 * POST /assignments/import/apply — create every proposed handover as a DRAFT, all or nothing.
 *
 * The file is re-validated first (the preview may be minutes old): ANY line with an error refuses the whole
 * file and the error list comes back instead. The drafts are then written in ONE transaction — a failure
 * anywhere rolls the import back and leaves the inventory exactly as it was.
 *
 * @returns {{ created:number, drafts:Array, summary:object }}
 */
async function applyProposal(buffer, userId) {
  const { data, ctx } = await analyze(buffer);
  const all = [...data.rows, ...data.accessories];
  const failed = all.filter((e) => e.status === 'error');
  if (failed.length) {
    throw badRequest(`The file was not imported: ${failed.length} line(s) have errors`, failed.map((e) => ({
      path: `${e.sheet} line ${e.line}`,
      message: e.errors.map((x) => x.message).join('; '),
      line: e.line,
      sheet: e.sheet,
      assetCode: e.assetCode,
      errors: e.errors,
    })));
  }

  // What will be created: every Proposal line, plus the accessories that are not attached to a phone in
  // this file (a dangling "Attach to" makes the accessory its own ASSET handover).
  const ownRowAccessories = data.accessories.filter((a) => !a.attachedToPhone);
  const planned = [...data.rows, ...ownRowAccessories];
  if (!planned.length) throw badRequest('The file has no handovers to import', [{ path: 'file', message: 'no usable rows' }]);

  const now = new Date();
  const assetIds = [
    ...planned.map((e) => e.assetId),
    ...data.accessories.filter((a) => a.attachedToPhone).map((a) => a.assetId),
  ].filter(Boolean);

  const drafts = await prisma.$transaction(
    async (tx) => {
      // The app's own dual-active guard, once for every asset this file touches: a race with another
      // handover of the same asset is a 409 naming it, never a half-written import.
      await svc.assertAssetsFree(assetIds, tx);

      const seatCache = new Map();
      const created = [];

      for (const entry of data.rows) {
        const workIdentityId = await ensureSeat(tx, ctx, entry, seatCache);
        const isPhone = entry.kind === 'PHONE';
        const attached = isPhone ? data.accessories.filter((a) => a.attachedToPhone && fold(a.attachedToPhone) === fold(entry.assetCode)) : [];
        const items = [
          { assetId: entry.assetId, role: 'PRIMARY', conditionAtHandover: entry.condition },
          ...attached.map((a) => ({ assetId: a.assetId, role: 'BUNDLED', conditionAtHandover: a.condition })),
        ];
        const assignment = await createDraft(tx, {
          entry,
          employeeId: entry.employeeId,
          workIdentityId,
          items,
          type: isPhone ? 'PHONE' : typeForCategory(ctx.assetByCode.get(fold(entry.assetCode))),
          now,
          userId,
        });
        created.push({
          line: entry.line,
          sheet: entry.sheet,
          kind: isPhone ? 'PHONE' : 'ASSET',
          type: assignment.type,
          assignmentId: assignment.id,
          assignmentCode: assignment.assignmentCode,
          employeeId: entry.employeeId,
          employeeName: entry.employeeName,
          assetCode: entry.assetCode,
          workIdentityId: assignment.workIdentityId ?? null,
          workIdentity: entry.seat?.name ?? null,
          items: items.length,
          accessories: attached.map((a) => a.assetCode),
        });
      }

      for (const entry of ownRowAccessories) {
        const asset = ctx.assetByCode.get(fold(entry.assetCode));
        const isPhone = asset ? isPhoneAsset(asset) : false;
        const workIdentityId = await ensureSeat(tx, ctx, entry, seatCache);
        const items = [{ assetId: entry.assetId, role: 'PRIMARY', conditionAtHandover: entry.condition }];
        const assignment = await createDraft(tx, {
          entry,
          employeeId: entry.employeeId,
          workIdentityId,
          items,
          type: isPhone ? 'PHONE' : typeForCategory(asset),
          now,
          userId,
        });
        created.push({
          line: entry.line,
          sheet: entry.sheet,
          kind: isPhone ? 'PHONE' : 'ASSET',
          type: assignment.type,
          assignmentId: assignment.id,
          assignmentCode: assignment.assignmentCode,
          employeeId: entry.employeeId,
          employeeName: entry.employeeName,
          assetCode: entry.assetCode,
          workIdentityId: assignment.workIdentityId ?? null,
          workIdentity: entry.seat?.name ?? null,
          items: 1,
          accessories: [],
        });
      }
      return created;
    },
    { timeout: 120000, maxWait: 15000 },
  );

  return {
    created: drafts.length,
    drafts,
    summary: data.summary,
    phoneDrafts: drafts.filter((d) => d.kind === 'PHONE').length,
    assetDrafts: drafts.filter((d) => d.kind === 'ASSET').length,
    accessoriesAttached: drafts.reduce((n, d) => n + d.accessories.length, 0),
  };
}

module.exports = {
  preview,
  applyProposal,
};
