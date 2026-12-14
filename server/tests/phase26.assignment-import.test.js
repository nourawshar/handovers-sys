'use strict';
/**
 * Phase 26 — card BE-26A: import handovers from the approved assignment proposal.
 *
 * The owner approved the reviewer's proposal workbook (Proposal + Accessories + Conflicts + No holder).
 * This suite proves, over the real API, that the app can consume it:
 *
 *   - preview reads the Proposal sheet BY HEADER NAME (both the card's 8-column layout and the approved
 *     file's 13 columns), counts every line and writes nothing;
 *   - every refusal the card lists is a per-line status with the card's own wording — never a 500:
 *     asset not found, asset archived, already handed over (A-…), employee not found (real name, then work
 *     name), listed twice in this file, kind says PHONE but the asset is a Computer, phone rows must use
 *     Kind=PHONE;
 *   - an accessory whose "Attach to" points at a phone that is not in the file is a WARNING and becomes its
 *     own ASSET handover;
 *   - apply creates only DRAFTs: status DRAFT, no assignedAt, the assets still AVAILABLE and unheld, the
 *     phone draft carrying its two accessories as items, the source line in the note, one
 *     `assignments.import` audit row;
 *   - the whole file is refused when ANY line is an error (all-or-nothing);
 *   - after the drafts are activated through the ordinary endpoint, re-applying the same file says
 *     "already handed over (A-…)";
 *   - a TEAM_LEADER gets 403 (reports:export), a MANAGER gets the preview.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and resets its own rows through Prisma, so the file can
 * be run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or
 * handovers_dev:
 *
 *   createdb p26a
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p26a?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3161 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3161 node --test tests/phase26.assignment-import.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase26.assignment-import.test.js needs BASE_URL (your own server, e.g. http://localhost:3161)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase26.assignment-import.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to run against handovers_dev — use a scratch database');

const prisma = require('../src/db');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/* ───────────────────────────── tiny API client (same shape as the other suites) ───────────────────────────── */

class Client {
  constructor() {
    this.cookies = {};
  }
  cookieHeader() {
    return Object.entries(this.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  takeCookies(res) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies[pair.slice(0, i)] = v;
      else delete this.cookies[pair.slice(0, i)];
    }
  }
  async json(res) {
    this.takeCookies(res);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  async req(method, path, { body } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await this.json(res), headers: res.headers };
  }
  /** Multipart upload of an .xlsx buffer in the `file` field, like the asset import. */
  async upload(path, buffer, filename = 'proposal.xlsx') {
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type: XLSX }), filename);
    const res = await fetch(`${BASE}/api/v1${path}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: fd });
    return { status: res.status, body: await this.json(res), headers: res.headers };
  }
}

const sessions = new Map();
function as(username) {
  if (!sessions.has(username)) {
    sessions.set(
      username,
      (async () => {
        const passwords = { admin: 'Admin#12345', manager: 'Manager#12345', 'tl.tr1': 'Leader#12345' };
        const c = new Client();
        const r = await c.req('POST', '/auth/login', { body: { username, password: passwords[username] } });
        assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
        return c;
      })(),
    );
  }
  return sessions.get(username);
}

/* ───────────────────────────── workbook helpers ───────────────────────────── */

/** The approved proposal's own header row (13 columns) — the sheet the owner signed off. */
const APPROVED_HEADERS = ['Kind', 'Asset code', 'Category', 'Name', 'Employee (real name)', 'Work name', 'Department', 'Room', 'Condition', 'IMEI', 'Serial', 'Matched on', 'Notes'];
/** The card's minimum layout (8 columns) — the same import must read it too. */
const CARD_HEADERS = ['Kind', 'Asset code', 'Employee (real name)', 'Work name', 'Department', 'Room', 'Condition', 'Notes'];
const ACCESSORY_HEADERS = ['Asset code', 'Category', 'Name', 'Employee', 'Room', 'For phone (from note)', 'Attach to (phone code)', 'Notes'];

/** A proposal workbook: `proposal` is an array of arrays matching `headers`; `accessories` likewise. */
async function workbook({ headers = APPROVED_HEADERS, proposal = [], accessories = null, accessoryHeaders = ACCESSORY_HEADERS, sheetName = 'Proposal' } = {}) {
  const wb = new ExcelJS.Workbook();
  const ps = wb.addWorksheet(sheetName);
  ps.addRow(headers);
  for (const row of proposal) ps.addRow(row);
  if (accessories) {
    const xs = wb.addWorksheet('Accessories');
    xs.addRow(accessoryHeaders);
    for (const row of accessories) xs.addRow(row);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** A row of the approved 13-column sheet; columns the test does not care about stay empty. */
const approvedRow = ({ kind, code, category = '', name = '', employee, workName = '', department = 'Call Center', room = '', condition = 'GOOD', notes = '' }) =>
  [kind, code, category, name, employee, workName, department, room, condition, '', '', employee, notes];
const accessoryRow = ({ code, employee, attachTo = '', room = 'TR1', notes = '' }) => [code, '', '', employee, room, '', attachTo, notes];

/**
 * The owner's own proposal header row, exactly as the reviewer exports it for the 156-row file: the seat
 * column is "Seat (work name)", and Category / Name / Seat chosen by / IMEI / Serial / Matched on are the
 * review aids the format carries on purpose.
 */
const OWNER_PROPOSAL_HEADERS = [
  'Kind', 'Asset code', 'Category', 'Name', 'Employee (real name)', 'Seat (work name)', 'Seat chosen by',
  'Department', 'Room', 'Condition', 'IMEI', 'Serial', 'Matched on', 'Notes',
];
const OWNER_ACCESSORY_HEADERS = ['Asset code', 'Category', 'Name', 'Employee', 'Room', 'For phone (from note)', 'Attach to (phone code)', 'Notes'];

/** A row of the owner's 14-column sheet; only the columns the test needs are filled. */
const ownerRow = ({
  kind, code, category = '', name = '', employee, seat = '', seatChosenBy = 'room', department = 'Call Center',
  room = 'TR1', condition = 'GOOD', imei = '', serial = '', matchedOn = '', notes = '',
}) => [kind, code, category, name, employee, seat, seatChosenBy, department, room, condition, imei, serial, matchedOn, notes];
const ownerAccessoryRow = ({ code, employee, attachTo = '', forPhone = '', room = 'TR1', notes = '' }) => [code, '', '', employee, room, forPhone, attachTo, notes];

const preview = async (client, buffer) => client.upload('/assignments/import/preview', buffer);
const apply = async (client, buffer) => client.upload('/assignments/import/apply', buffer);

/** The one error message a preview line carries (the suite mostly asserts on one). */
const errorOf = (entry) => entry.errors.map((e) => e.message).join(' | ');
/** The one warning message a preview line carries. */
const warningOf = (entry) => entry.warnings.map((w) => w.message).join(' | ');

/* ───────────────────────────── fixtures ───────────────────────────── */

const RUN = String(Date.now()).slice(-6);
/** Every record this suite owns starts with this marker, so cleanup can find it. */
const MARK = `P26A-${RUN}`;
let admin;
let roomTR1;
let deptCallCenter;
let phonesCat;
let laptopsCat;
let computersCat;
let simCat;
let cableCat;
let employee;
/** Employees the work-name fallback resolves to. */
let workEmployee;
/** A hospital (non-Call-Center) employee: a laptop in their hands carries no seat. */
let hospitalEmployee;
/** A seat handed to `workEmployee` RIGHT NOW (a live handover) — never borrowable. */
let heldSeat;
/** A seat nobody holds: a Call Center ASSET row may keep it. */
let freeSeat;
/** The assignment code that holds the "already handed over" fixture. */
let heldAssignmentCode;
const fx = {}; // code → asset, filled in before()

async function makeAsset(code, categoryId, extra = {}) {
  return prisma.asset.create({ data: { code, categoryId, name: `P26A fixture ${code}`, condition: 'GOOD', status: 'AVAILABLE', roomId: roomTR1.id, ...extra } });
}

async function cleanup() {
  const assets = await prisma.asset.findMany({ where: { code: { startsWith: MARK } }, select: { id: true } });
  const assetIds = assets.map((a) => a.id);
  const employees = await prisma.employee.findMany({ where: { fullName: { contains: RUN } }, select: { id: true } });
  const employeeIds = employees.map((e) => e.id);
  const assignments = await prisma.assignment.findMany({
    where: { OR: [{ assetId: { in: assetIds } }, { employeeId: { in: employeeIds } }] },
    select: { id: true },
  });
  const ids = assignments.map((a) => a.id);
  if (ids.length) {
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.assignmentItem.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.phoneAssignmentDetail.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.assignment.deleteMany({ where: { id: { in: ids } } });
  }
  // Seats the import created for this suite's work names only.
  await prisma.workIdentity.deleteMany({ where: { name: { startsWith: MARK } } });
  if (assetIds.length) await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
  if (employeeIds.length) await prisma.employee.deleteMany({ where: { id: { in: employeeIds } } });
  await prisma.auditLog.deleteMany({ where: { action: 'assignments.import' } });
}

before(async () => {
  admin = await as('admin');
  roomTR1 = await prisma.room.findUnique({ where: { code: 'TR1' } });
  deptCallCenter = await prisma.departmentTeam.findUnique({ where: { name: 'Call Center' } });
  const cat = async (name) => {
    const c = await prisma.assetCategory.findFirst({ where: { name } });
    assert.ok(c, `seeded category ${name} exists`);
    return c;
  };
  phonesCat = await cat('Phones');
  laptopsCat = await cat('Laptops');
  computersCat = await cat('Computers');
  simCat = await cat('SIM Cards');
  cableCat = await cat('Charger Cables');
  assert.ok(roomTR1 && deptCallCenter, 'seeded room TR1 and department Call Center exist');

  await cleanup();

  employee = await prisma.employee.create({
    data: { fullName: `P26A Real ${RUN}`, departmentTeamId: deptCallCenter.id, roomId: roomTR1.id },
  });
  workEmployee = await prisma.employee.create({
    data: { fullName: `P26A Work ${RUN}`, departmentTeamId: deptCallCenter.id, roomId: roomTR1.id },
  });

  // The happy path: one phone (2 accessories) + one laptop.
  fx.phone = await makeAsset(`${MARK}-PHONE`, phonesCat.id);
  fx.laptop = await makeAsset(`${MARK}-LAPTOP`, laptopsCat.id);
  fx.sim1 = await makeAsset(`${MARK}-SIM1`, simCat.id, { condition: 'NEW' });
  fx.sim2 = await makeAsset(`${MARK}-SIM2`, simCat.id, { condition: 'NEW' });
  // Refusal fixtures — one asset per case, so no case can be explained by another.
  fx.archived = await makeAsset(`${MARK}-ARCHIVED`, laptopsCat.id, { status: 'DISPOSED' });
  fx.held = await makeAsset(`${MARK}-HELD`, laptopsCat.id);
  fx.phoneAsAsset = await makeAsset(`${MARK}-PHONE-AS-ASSET`, phonesCat.id);
  fx.computerAsPhone = await makeAsset(`${MARK}-COMPUTER-AS-PHONE`, computersCat.id);
  fx.dupe = await makeAsset(`${MARK}-DUPE`, laptopsCat.id);
  fx.workName = await makeAsset(`${MARK}-WORKNAME`, laptopsCat.id);
  fx.cable = await makeAsset(`${MARK}-CABLE`, cableCat.id);
  fx.allGood = await makeAsset(`${MARK}-ALLGOOD`, laptopsCat.id);
  fx.fallback = await makeAsset(`${MARK}-FALLBACK`, laptopsCat.id);
  // Seat-rule fixtures.
  fx.noSeatPhone = await makeAsset(`${MARK}-PHONE-NOSEAT`, phonesCat.id);
  fx.newSeatPhone = await makeAsset(`${MARK}-PHONE-NEWSEAT`, phonesCat.id);
  fx.borrowPhone = await makeAsset(`${MARK}-PHONE-BORROW`, phonesCat.id);
  fx.hospitalLaptop = await makeAsset(`${MARK}-HOSPITAL-LAPTOP`, laptopsCat.id);
  fx.ccLaptop = await makeAsset(`${MARK}-CC-LAPTOP`, laptopsCat.id);
  fx.accPhone = await makeAsset(`${MARK}-ACC-PHONE`, phonesCat.id);
  fx.accAttached = await makeAsset(`${MARK}-ACC-ATTACHED`, cableCat.id);
  fx.accOrphan = await makeAsset(`${MARK}-ACC-ORPHAN`, cableCat.id);
  fx.seatHeld = await makeAsset(`${MARK}-SEAT-HELD`, laptopsCat.id);
  // The owner's own header row ("Seat (work name)" + the review columns) reads as-is.
  fx.ownerPhone = await makeAsset(`${MARK}-OWNER-PHONE`, phonesCat.id);
  fx.ownerLaptop = await makeAsset(`${MARK}-OWNER-LAPTOP`, laptopsCat.id);
  fx.ownerSim = await makeAsset(`${MARK}-OWNER-SIM`, simCat.id, { condition: 'NEW' });

  // The held laptop really is held: an ordinary ACTIVE generic handover for it.
  const heldFor = await prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } });
  const held = await admin.req('POST', '/assignments/generic', {
    body: { type: 'LAPTOP', employeeId: heldFor.id, assetId: fx.held.id, notes: 'P26A holder' },
  });
  assert.equal(held.status, 201, `seed the held asset: ${JSON.stringify(held.body)}`);
  heldAssignmentCode = held.body.data.assignmentCode;

  // Two seats: one `workEmployee` holds right now (a live handover), one nobody holds.
  heldSeat = await prisma.workIdentity.create({
    data: { name: `${MARK} HELD SEAT`, roomId: roomTR1.id, departmentTeamId: deptCallCenter.id },
  });
  freeSeat = await prisma.workIdentity.create({
    data: { name: `${MARK} FREE SEAT`, roomId: roomTR1.id, departmentTeamId: deptCallCenter.id },
  });
  const seatHeld = await admin.req('POST', '/assignments/generic', {
    body: {
      type: 'LAPTOP',
      employeeId: workEmployee.id,
      assetId: fx.seatHeld.id,
      workIdentity: { name: heldSeat.name, roomId: roomTR1.id, departmentTeamId: deptCallCenter.id },
    },
  });
  assert.equal(seatHeld.status, 201, `seed the held seat: ${JSON.stringify(seatHeld.body)}`);
  assert.equal(seatHeld.body.data.workIdentity.id, heldSeat.id, 'the seat is live on workEmployee');

  // A hospital employee: their handovers belong to no seat.
  const hospitalDept = await prisma.departmentTeam.findFirst({ where: { type: 'HOSPITAL' } });
  assert.ok(hospitalDept, 'a hospital department exists in the seed');
  hospitalEmployee = await prisma.employee.create({
    data: { fullName: `P26A Hospital ${RUN}`, departmentTeamId: hospitalDept.id, roomId: roomTR1.id },
  });
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. preview ───────────────────────────── */

test('preview: the approved 13-column sheet and the card 8-column sheet both read, counted per line, writing nothing', async () => {
  const approved = await workbook({
    proposal: [
      approvedRow({ kind: 'PHONE', code: fx.phone.code, category: 'Phones', name: 'Samsung', employee: employee.fullName, workName: `Seat ${RUN}`, room: 'TR1' }),
      approvedRow({ kind: 'ASSET', code: fx.laptop.code, category: 'Laptops', name: 'Lenovo', employee: employee.fullName, workName: `Seat ${RUN}`, room: 'TR1', condition: 'FAIR' }),
    ],
    accessories: [
      accessoryRow({ code: fx.sim1.code, employee: employee.fullName, attachTo: fx.phone.code }),
      accessoryRow({ code: fx.sim2.code, employee: employee.fullName, attachTo: fx.phone.code }),
    ],
  });

  const r = await preview(admin, approved);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.deepEqual(d.summary, { total: 4, ready: 4, warning: 0, error: 0, phone: 1, asset: 1, accessories: 2, attached: 2 });
  assert.equal(d.rows.length, 2, 'two Proposal lines');
  assert.equal(d.accessories.length, 2, 'two Accessories lines');
  assert.equal(d.rows[0].status, 'ready');
  assert.equal(d.rows[0].assetName, `P26A fixture ${fx.phone.code}`, 'the asset is resolved from the DB, by code');
  assert.equal(d.rows[0].employeeId, employee.id, 'the employee is resolved by real name');
  assert.equal(d.rows[1].condition, 'FAIR', 'the row condition is read');
  assert.equal(d.accessories[0].attachedToPhone, fx.phone.code, 'the accessory attaches to the phone of this file');
  assert.deepEqual(d.accessories[0].warnings, []);
  // The approved sheet's review columns (Category, Name, IMEI, Serial, Matched on) are recognised and
  // skipped — nothing about the owner's own format is reported as "ignored".
  assert.deepEqual(d.columns.proposal.ignored, []);
  assert.deepEqual(d.ignoredColumns, [], 'the approved format leaves no ignored column to report');

  // The card's 8-column layout reads the same way (headers are matched by name, not by position).
  const card = await workbook({
    headers: CARD_HEADERS,
    proposal: [['ASSET', fx.fallback.code, employee.fullName, `Seat ${RUN}`, 'Call Center', 'TR1', 'good', '']],
  });
  const r2 = await preview(admin, card);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.deepEqual(r2.body.data.summary, { total: 1, ready: 1, warning: 0, error: 0, phone: 0, asset: 1, accessories: 0, attached: 0 });
  assert.equal(r2.body.data.rows[0].condition, 'GOOD', 'a lower-case condition is read');

  // Preview writes NOTHING: no assignment names the fixture assets yet.
  const count = await prisma.assignment.count({ where: { assetId: { in: [fx.phone.id, fx.laptop.id, fx.fallback.id] } } });
  assert.equal(count, 0, 'a preview never creates an assignment');
});

/* ─────────────────── 1b. the owner's own header row is not "ignored columns" ─────────────────── */

test('preview: the owner\'s exact header row is accepted as-is — "Seat (work name)" is read, the review columns are not ignored', async () => {
  const wb = await workbook({
    headers: OWNER_PROPOSAL_HEADERS,
    proposal: [
      ownerRow({
        kind: 'PHONE', code: fx.ownerPhone.code, category: 'Phones', name: 'Samsung', employee: employee.fullName,
        seat: `Seat ${RUN}`, seatChosenBy: 'device name in the note', imei: '356789012345678', serial: 'SN-1', matchedOn: employee.fullName,
      }),
      ownerRow({
        kind: 'ASSET', code: fx.ownerLaptop.code, category: 'Laptops', name: 'Lenovo', employee: employee.fullName,
        seat: `Seat ${RUN}`, seatChosenBy: 'room', serial: 'SN-2', matchedOn: employee.fullName,
      }),
    ],
    accessoryHeaders: OWNER_ACCESSORY_HEADERS,
    accessories: [ownerAccessoryRow({ code: fx.ownerSim.code, employee: employee.fullName, attachTo: fx.ownerPhone.code, forPhone: 'from the note' })],
  });

  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.deepEqual(
    d.summary,
    { total: 3, ready: 3, warning: 0, error: 0, phone: 1, asset: 1, accessories: 1, attached: 1 },
    'every line of the owner\'s file is read with zero errors',
  );
  assert.equal(d.rows[0].workName, `Seat ${RUN}`, '"Seat (work name)" is the Work name — the phone row keeps its seat');
  assert.equal(d.rows[1].workName, `Seat ${RUN}`, 'an ASSET row reads the same column');
  assert.equal(d.rows[0].status, 'ready', 'the review columns are not errors either');

  // The whole point of the card: the owner's own format leaves nothing to report as "ignored".
  assert.deepEqual(d.ignoredColumns, [], 'the owner\'s header set yields ignoredColumns: []');
  assert.deepEqual(d.columns.proposal.ignored, []);
  assert.deepEqual(d.columns.accessories.ignored, []);
  // Each sheet is compared with its OWN columns: the Accessories-only header is never held against Proposal.
  assert.ok(!d.columns.proposal.ignored.includes('For phone (from note)'), 'an Accessories header is not a Proposal complaint');
  assert.deepEqual(d.columns.accessories.matched, ['Asset code', 'Employee', 'Room', 'Attach to (phone code)', 'Notes']);

  // "Seat" alone is the short form of the same column.
  const short = await workbook({
    headers: ['Kind', 'Asset code', 'Employee (real name)', 'Seat', 'Department', 'Room', 'Condition', 'Notes'],
    proposal: [['PHONE', fx.ownerPhone.code, employee.fullName, `Seat ${RUN}`, 'Call Center', 'TR1', 'GOOD', '']],
  });
  const r2 = await preview(admin, short);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.data.rows[0].workName, `Seat ${RUN}`, '"Seat" is accepted as the Work name too');
});

test('preview: a header neither sheet knows ("Banana") is reported once, even when both sheets carry it', async () => {
  const wb = await workbook({
    headers: [...OWNER_PROPOSAL_HEADERS, 'Banana'],
    proposal: [
      [...ownerRow({ kind: 'ASSET', code: fx.ownerLaptop.code, employee: employee.fullName, seat: `Seat ${RUN}` }), 'yellow'],
    ],
    accessoryHeaders: [...OWNER_ACCESSORY_HEADERS, 'Banana'],
    accessories: [ownerAccessoryRow({ code: fx.ownerSim.code, employee: employee.fullName, attachTo: fx.ownerPhone.code })].map((row) => [...row, 'yellow']),
  });

  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.deepEqual(d.ignoredColumns, ['Banana'], 'one unknown header is one complaint for the whole file');
  assert.deepEqual(d.columns.proposal.ignored, ['Banana'], 'the Proposal sheet reports it');
  assert.deepEqual(d.columns.accessories.ignored, ['Banana'], 'the Accessories sheet reports it too');
  assert.equal(d.summary.error, 0, 'an unknown header never blocks the file');
  assert.equal(d.summary.total, 2, 'both lines are still read');
});

test('preview: "employee not found by real name, then by work name" — the work name is the second pass', async () => {
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'ASSET', code: fx.workName.code, employee: `nobody ${RUN}`, workName: workEmployee.fullName, room: 'TR1' }),
      approvedRow({ kind: 'ASSET', code: fx.dupe.code, employee: `nobody ${RUN}`, workName: `nobody either ${RUN}`, room: 'TR1' }),
    ],
  });
  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [byWorkName, notFound] = r.body.data.rows;
  assert.equal(byWorkName.status, 'ready', 'the work name finds the employee');
  assert.equal(byWorkName.employeeId, workEmployee.id);
  assert.equal(notFound.status, 'error');
  assert.equal(errorOf(notFound), 'employee not found');
  assert.equal(notFound.errors[0].code, 'employeeNotFound');
});

/* ───────────────────────────── 2. every refusal of the card ───────────────────────────── */

test('preview: asset not found, asset is archived and already handed over (A-…) are per-line errors', async () => {
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'ASSET', code: `${MARK}-DOES-NOT-EXIST`, employee: employee.fullName }),
      approvedRow({ kind: 'ASSET', code: fx.archived.code, employee: employee.fullName }),
      approvedRow({ kind: 'ASSET', code: fx.held.code, employee: employee.fullName }),
    ],
  });
  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [missing, archived, held] = r.body.data.rows;
  assert.equal(missing.status, 'error');
  assert.equal(errorOf(missing), 'asset not found');
  assert.equal(archived.status, 'error');
  assert.equal(errorOf(archived), 'asset is archived');
  assert.equal(held.status, 'error');
  assert.equal(errorOf(held), `already handed over (${heldAssignmentCode})`, 'the holder assignment is named');
  assert.equal(held.errors[0].code, 'alreadyHandedOver');
  assert.equal(r.body.data.summary.error, 3, 'the summary counts the errors');
});

test('preview: a code listed twice in one file is "listed twice in this file"', async () => {
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'ASSET', code: fx.dupe.code, employee: employee.fullName }),
      approvedRow({ kind: 'ASSET', code: fx.dupe.code, employee: employee.fullName }),
    ],
  });
  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [first, second] = r.body.data.rows;
  assert.equal(first.status, 'ready', 'the first line owns the code');
  assert.equal(second.status, 'error');
  assert.equal(errorOf(second), 'listed twice in this file');
  assert.equal(r.body.data.summary.error, 1);
  assert.equal(r.body.data.summary.ready, 1);
});

test('preview: kind vs the asset category — "kind says PHONE but the asset is a Computer" and "phone rows must use Kind=PHONE"', async () => {
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'PHONE', code: fx.computerAsPhone.code, employee: employee.fullName, workName: `Seat ${RUN}`, room: 'TR1' }),
      approvedRow({ kind: 'ASSET', code: fx.phoneAsAsset.code, employee: employee.fullName }),
    ],
  });
  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [phoneRow, assetRow] = r.body.data.rows;
  assert.equal(phoneRow.status, 'error');
  assert.equal(errorOf(phoneRow), 'kind says PHONE but the asset is a Computer');
  assert.equal(assetRow.status, 'error');
  assert.equal(errorOf(assetRow), 'phone rows must use Kind=PHONE');
});

test('preview: an accessory whose "Attach to" is not a phone in this file is a WARNING and becomes its own ASSET row', async () => {
  const wb = await workbook({
    proposal: [approvedRow({ kind: 'PHONE', code: fx.phone.code, employee: employee.fullName, workName: `Seat ${RUN}`, room: 'TR1' })],
    accessories: [accessoryRow({ code: fx.cable.code, employee: employee.fullName, attachTo: `${MARK}-NOT-IN-FILE` })],
  });
  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [cable] = r.body.data.accessories;
  assert.equal(cable.status, 'warning');
  assert.equal(cable.attachedToPhone, null);
  assert.equal(cable.becomesOwnRow, true);
  assert.match(warningOf(cable), /not a phone handover in this file — the accessory becomes its own ASSET handover/);
  assert.equal(r.body.data.summary.warning, 1);
  assert.equal(r.body.data.summary.error, 0, 'a dangling attach never blocks the file');
});

/* ───────────────────── 2b. the seat: a phone always has one, and never borrows it ───────────────────── */

test('preview: a PHONE row with no Work name is an error — the receipt prints the seat', async () => {
  const wb = await workbook({
    proposal: [approvedRow({ kind: 'PHONE', code: fx.noSeatPhone.code, employee: employee.fullName, room: 'TR1' })],
  });
  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [row] = r.body.data.rows;
  assert.equal(row.status, 'error', 'a phone handover without its seat is incomplete');
  assert.equal(row.errors[0].code, 'workNameRequired');
  assert.match(errorOf(row), /must name its seat in Work name/);
});

test('preview: a PHONE row whose Work name is another employee\'s seat is an error — a work identity is never borrowed', async () => {
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'PHONE', code: fx.borrowPhone.code, employee: employee.fullName, workName: heldSeat.name, room: 'TR1' }),
      // The same Work name on an ASSET line is no borrow: that line carries no seat at all.
      approvedRow({ kind: 'ASSET', code: fx.ccLaptop.code, employee: employee.fullName, workName: heldSeat.name, room: 'TR1' }),
    ],
  });
  const r = await preview(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [phoneLine, assetLine] = r.body.data.rows;
  assert.equal(phoneLine.status, 'error');
  assert.equal(phoneLine.errors[0].code, 'seatBelongsToAnotherEmployee');
  assert.equal(
    errorOf(phoneLine),
    `the seat "${heldSeat.name}" belongs to another employee (${workEmployee.fullName}) — a work identity is never borrowed`,
  );
  assert.equal(assetLine.status, 'ready', 'an ASSET line carries no seat rather than another employee\'s');
  assert.equal(r.body.data.summary.error, 1, 'only the phone line blocks the file');
});

/* ───────────────────────────── 3. apply ───────────────────────────── */

test('apply: creates DRAFTs only (assets stay AVAILABLE), the phone draft carries its 2 accessories, one audit row', async () => {
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'PHONE', code: fx.phone.code, employee: employee.fullName, workName: `Seat ${RUN}`, room: 'TR1' }),
      approvedRow({ kind: 'ASSET', code: fx.laptop.code, employee: employee.fullName, workName: `Seat ${RUN}`, room: 'TR1', condition: 'FAIR' }),
    ],
    accessories: [
      accessoryRow({ code: fx.sim1.code, employee: employee.fullName, attachTo: fx.phone.code }),
      accessoryRow({ code: fx.sim2.code, employee: employee.fullName, attachTo: fx.phone.code }),
    ],
  });

  const auditsBefore = await prisma.auditLog.count({ where: { action: 'assignments.import' } });
  const r = await apply(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.equal(d.created, 2, 'one draft per handover — the two accessories are items, not handovers');
  assert.equal(d.phoneDrafts, 1);
  assert.equal(d.assetDrafts, 1);

  const phoneDraft = d.drafts.find((x) => x.kind === 'PHONE');
  const laptopDraft = d.drafts.find((x) => x.kind === 'ASSET');
  assert.equal(phoneDraft.type, 'PHONE');
  assert.equal(phoneDraft.workIdentity, `Seat ${RUN}`, 'the phone draft is recorded under its seat');
  assert.equal(laptopDraft.workIdentity, `Seat ${RUN}`, 'the same employee\'s ASSET line rides the seat this file creates for them');
  assert.deepEqual(phoneDraft.accessories.sort(), [fx.sim1.code, fx.sim2.code].sort());
  assert.equal(phoneDraft.items, 3, 'PRIMARY + the two accessories');
  assert.equal(laptopDraft.type, 'LAPTOP');
  assert.equal(laptopDraft.items, 1);

  // Through the ordinary detail endpoint: DRAFT, no assignedAt, the source line in the note.
  const today = new Date().toISOString().slice(0, 10);
  for (const draft of [phoneDraft, laptopDraft]) {
    const detail = await admin.req('GET', `/assignments/${draft.assignmentId}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.data.status, 'DRAFT');
    assert.equal(detail.body.data.assignedAt, null, 'a draft has no handover date');
    assert.equal(detail.body.data.notes, `Imported ${today} from assignment proposal, line ${draft.line}`);
    assert.equal(detail.body.data.employee.id, employee.id);
  }

  // The phone draft's items: PRIMARY + the two accessories, in the row's condition.
  const phoneFull = await admin.req('GET', `/assignments/${phoneDraft.assignmentId}`);
  const roles = phoneFull.body.data.items.map((i) => [i.role, i.asset.code]).sort();
  assert.deepEqual(roles, [['BUNDLED', fx.sim1.code], ['BUNDLED', fx.sim2.code], ['PRIMARY', fx.phone.code]].sort());
  assert.equal(phoneFull.body.data.phoneDetail !== null, true, 'a phone draft carries its phoneDetail so it can be activated');

  // "draft does not hold them": every asset is still AVAILABLE and unheld.
  const assets = await prisma.asset.findMany({ where: { id: { in: [fx.phone.id, fx.laptop.id, fx.sim1.id, fx.sim2.id] } } });
  for (const a of assets) {
    assert.equal(a.status, 'AVAILABLE', `${a.code} is still AVAILABLE`);
    assert.equal(a.currentHolderEmployeeId, null, `${a.code} has no holder`);
  }

  const audits = await prisma.auditLog.findMany({ where: { action: 'assignments.import' } });
  assert.equal(audits.length - auditsBefore, 1, 'exactly one assignments.import audit row');
  assert.equal(audits[0].meta.created, 2);
  assert.equal(audits[0].meta.summary.total, 4);
  assert.equal(audits[0].meta.accessoriesAttached, 2);

  // Remember the codes for the re-apply test.
  globalThis.__happy = { phone: phoneDraft, laptop: laptopDraft, buffer: wb };
});

test('apply: refuses the WHOLE file when any line has an error (all-or-nothing)', async () => {
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'ASSET', code: fx.allGood.code, employee: employee.fullName }),
      approvedRow({ kind: 'ASSET', code: `${MARK}-MISSING`, employee: employee.fullName }),
    ],
  });
  const before = await prisma.assignment.count({ where: { assetId: fx.allGood.id } });
  const r = await apply(admin, wb);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'BAD_REQUEST');
  assert.match(r.body.error.message, /not imported: 1 line\(s\) have errors/);
  assert.equal(r.body.error.details.length, 1);
  assert.equal(r.body.error.details[0].assetCode, `${MARK}-MISSING`);
  assert.match(r.body.error.details[0].message, /asset not found/);
  assert.equal(before, 0, 'the valid line had no handover before the file was refused');
  assert.equal(await prisma.assignment.count({ where: { assetId: fx.allGood.id } }), 0, 'the valid line was not written');
});

test('apply: a dangling accessory attach creates the accessory as its own ASSET handover', async () => {
  const wb = await workbook({
    proposal: [],
    accessories: [accessoryRow({ code: fx.cable.code, employee: employee.fullName, attachTo: `${MARK}-NOT-IN-FILE`, room: 'TR1' })],
  });
  const r = await apply(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.created, 1);
  const [draft] = r.body.data.drafts;
  assert.equal(draft.kind, 'ASSET');
  assert.equal(draft.assetCode, fx.cable.code);
  assert.equal(draft.sheet, 'Accessories');
  const detail = await admin.req('GET', `/assignments/${draft.assignmentId}`);
  assert.equal(detail.body.data.status, 'DRAFT');
  assert.equal(detail.body.data.notes, `Imported ${new Date().toISOString().slice(0, 10)} from assignment proposal, line 2`);
});

test('apply: a PHONE row for an employee with no seat yet creates it for them (the row\'s room and department)', async () => {
  const seatName = `${MARK} NEW SEAT`;
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'PHONE', code: fx.newSeatPhone.code, employee: employee.fullName, workName: seatName, department: 'Call Center', room: 'TR1' }),
    ],
  });
  const r = await apply(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [draft] = r.body.data.drafts;
  assert.equal(draft.kind, 'PHONE');
  assert.equal(draft.workIdentity, seatName, 'the response names the seat that was created');

  const seat = await prisma.workIdentity.findFirst({ where: { name: seatName } });
  assert.ok(seat, 'the seat exists now');
  assert.equal(seat.roomId, roomTR1.id, 'the seat is created in the row\'s room');
  assert.equal(seat.departmentTeamId, deptCallCenter.id, 'the seat is filed under the row\'s department');
  assert.equal(draft.workIdentityId, seat.id);
  const assignment = await prisma.assignment.findUnique({ where: { id: draft.assignmentId }, select: { workIdentityId: true } });
  assert.equal(assignment.workIdentityId, seat.id, 'the draft is recorded under that seat');
});

test('apply: a non-Call-Center ASSET row carries no work identity, a Call Center one keeps the seat it already has', async () => {
  const wb = await workbook({
    proposal: [
      approvedRow({ kind: 'ASSET', code: fx.hospitalLaptop.code, employee: hospitalEmployee.fullName, workName: freeSeat.name, department: 'Muhasebe', room: 'TR1' }),
      approvedRow({ kind: 'ASSET', code: fx.ccLaptop.code, employee: employee.fullName, workName: freeSeat.name, department: 'Call Center', room: 'TR1' }),
    ],
  });
  const r = await apply(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const hospital = r.body.data.drafts.find((d) => d.assetCode === fx.hospitalLaptop.code);
  const callCenter = r.body.data.drafts.find((d) => d.assetCode === fx.ccLaptop.code);

  assert.equal(hospital.workIdentity, null, 'a hospital laptop is not handed over "as a seat"');
  assert.equal(hospital.workIdentityId, null);
  const hospitalRow = await prisma.assignment.findUnique({ where: { id: hospital.assignmentId }, select: { workIdentityId: true } });
  assert.equal(hospitalRow.workIdentityId, null, 'the hospital handover is written with no seat');

  assert.equal(callCenter.workIdentity, freeSeat.name, 'a Call Center employee keeps the seat that already exists');
  assert.equal(callCenter.workIdentityId, freeSeat.id);
});

test('apply: one accessory rides with the phone, the orphan becomes its own ASSET draft', async () => {
  const wb = await workbook({
    proposal: [approvedRow({ kind: 'PHONE', code: fx.accPhone.code, employee: employee.fullName, workName: `${MARK} ACC SEAT`, room: 'TR1' })],
    accessories: [
      accessoryRow({ code: fx.accAttached.code, employee: employee.fullName, attachTo: fx.accPhone.code }),
      accessoryRow({ code: fx.accOrphan.code, employee: employee.fullName, attachTo: `${MARK}-NOT-IN-FILE` }),
    ],
  });

  const p = await preview(admin, wb);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const [attached, orphan] = p.body.data.accessories;
  assert.equal(attached.status, 'ready');
  assert.equal(attached.attachedToPhone, fx.accPhone.code);
  assert.equal(attached.becomesOwnRow, false);
  assert.equal(orphan.status, 'warning');
  assert.equal(orphan.becomesOwnRow, true, 'the dangling accessory becomes its own ASSET handover');
  assert.match(warningOf(orphan), /becomes its own ASSET handover/);

  const r = await apply(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const phoneDraft = r.body.data.drafts.find((d) => d.kind === 'PHONE');
  const orphanDraft = r.body.data.drafts.find((d) => d.assetCode === fx.accOrphan.code);
  assert.equal(phoneDraft.items, 2, 'PRIMARY + the one accessory that attaches');
  assert.deepEqual(phoneDraft.accessories, [fx.accAttached.code]);
  assert.ok(orphanDraft, 'the orphan is a draft of its own');
  assert.equal(orphanDraft.kind, 'ASSET');
  assert.equal(orphanDraft.sheet, 'Accessories');
  assert.equal(orphanDraft.items, 1);
  const detail = await admin.req('GET', `/assignments/${orphanDraft.assignmentId}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.data.status, 'DRAFT');
  const attachedDetail = await admin.req('GET', `/assignments/${phoneDraft.assignmentId}`);
  const attachedCodes = (attachedDetail.body.data.items ?? []).map((i) => i.asset.code).sort();
  assert.deepEqual(attachedCodes, [fx.accAttached.code, fx.accPhone.code].sort(), 'the attached accessory is an item, not a handover');
});

test('apply: the owner\'s exact header row is accepted and the phone draft lands under the seat it names', async () => {
  const seatName = `${MARK} OWNER SEAT`;
  const wb = await workbook({
    headers: OWNER_PROPOSAL_HEADERS,
    proposal: [
      ownerRow({
        kind: 'PHONE', code: fx.ownerPhone.code, category: 'Phones', name: 'Samsung', employee: employee.fullName,
        seat: seatName, seatChosenBy: 'device name in the note', imei: '356789012345678', serial: 'SN-1', matchedOn: employee.fullName,
      }),
    ],
    accessoryHeaders: OWNER_ACCESSORY_HEADERS,
    accessories: [ownerAccessoryRow({ code: fx.ownerSim.code, employee: employee.fullName, attachTo: fx.ownerPhone.code, forPhone: 'from the note' })],
  });

  const r = await apply(admin, wb);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [draft] = r.body.data.drafts;
  assert.equal(draft.kind, 'PHONE');
  assert.equal(draft.assetCode, fx.ownerPhone.code);
  assert.equal(draft.items, 2, 'PRIMARY + the accessory the file attaches to it');

  // The seat the owner's sheet names is the seat the draft carries — not a missing one.
  assert.equal(draft.workIdentity, seatName, '"Seat (work name)" reaches the draft');
  const seat = await prisma.workIdentity.findFirst({ where: { name: seatName } });
  assert.ok(seat, 'the import created that seat');
  assert.equal(draft.workIdentityId, seat.id);
  const assignment = await prisma.assignment.findUnique({ where: { id: draft.assignmentId }, select: { workIdentityId: true, status: true } });
  assert.equal(assignment.status, 'DRAFT');
  assert.equal(assignment.workIdentityId, seat.id, 'the stored handover is recorded under that seat');
});

test('apply: re-running the same file while its drafts still exist refuses with "already in a draft"', async () => {
  const { buffer } = globalThis.__happy;
  const r = await apply(admin, buffer);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  const codes = r.body.error.details.map((x) => x.assetCode).sort();
  assert.deepEqual(codes, [fx.phone.code, fx.laptop.code, fx.sim1.code, fx.sim2.code].sort(), 'every reserved asset is named');
  for (const line of r.body.error.details) assert.match(line.message, /^already in a draft \(A-\d{6}\)$/);
});

test('apply: re-running the same file refuses with "already handed over" once the drafts are activated', async () => {
  const { phone, laptop, buffer } = globalThis.__happy;
  // The ordinary activation endpoint — the import itself never activates anything.
  for (const draft of [phone, laptop]) {
    const act = await admin.req('POST', `/assignments/${draft.assignmentId}/activate`);
    assert.equal(act.status, 200, JSON.stringify(act.body));
    assert.equal(act.body.data.status, 'ACTIVE');
  }

  const r = await apply(admin, buffer);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  const messages = r.body.error.details.map((x) => x.message).join('\n');
  assert.match(messages, /already handed over \(A-\d{6}\)/);
  const codes = r.body.error.details.map((x) => x.assetCode).sort();
  assert.deepEqual(codes, [fx.phone.code, fx.laptop.code, fx.sim1.code, fx.sim2.code].sort());
  const active = await prisma.assignment.findUnique({ where: { id: phone.assignmentId }, select: { status: true } });
  assert.equal(active.status, 'ACTIVE');
});

/* ───────────────────────────── 4. the door ───────────────────────────── */

test('RBAC: TEAM_LEADER gets 403 on preview and apply; MANAGER may preview', async () => {
  const wb = await workbook({ proposal: [approvedRow({ kind: 'ASSET', code: fx.fallback.code, employee: employee.fullName })] });
  const tl = await as('tl.tr1');
  const p = await preview(tl, wb);
  assert.equal(p.status, 403, JSON.stringify(p.body));
  assert.equal(p.body.error.code, 'FORBIDDEN');
  const a = await apply(tl, wb);
  assert.equal(a.status, 403, JSON.stringify(a.body));

  const manager = await as('manager');
  const m = await preview(manager, wb);
  assert.equal(m.status, 200, JSON.stringify(m.body));
});

test('preview: a workbook without a Proposal sheet is a 400, not a 500', async () => {
  const wb = await workbook({ sheetName: 'Sheet1', proposal: [['whatever']] });
  const r = await preview(admin, wb);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(r.body.error.message, /no "Proposal" sheet/);
});
