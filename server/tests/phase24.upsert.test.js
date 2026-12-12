'use strict';
/**
 * Phase 24 — card BE-24B (docs/PHASE_24_IMPORT_COLUMNS.md §2 + §3): re-importing a sheet UPDATES what is
 * already there.
 *
 * Before this card `validateAssetRow` refused any code that existed, so the owner could not refresh the phones he
 * had just archived: his re-import either errored or duplicated. This suite proves the upsert end to end:
 *
 *   §3 — every column lands on the record, per type: name, serial, condition, quantity, room, notes, code and
 *        IMEI for an asset; full name, department, room, phone, e-mail, status and notes for an employee;
 *   §3 — EVERY custom field of two categories (Chargers and Monitors) is imported, and a second import of the same
 *        sheet with changed values updates the record instead of duplicating it;
 *   §2 — the preview classifies rows create / update / error / skipped; the match order is code → serialNumber →
 *        imei; an archived (DISPOSED) asset is still an update and `restoreArchived` brings it back as AVAILABLE;
 *   §2 — `matchExisting: 'reject'` keeps the phase-14 refusal; an update never changes the code, the IMEI, the
 *        status of an assigned asset, its photos, its accounts or its assignment history;
 *   §2 — one `import.update` audit row per changed asset, plus the route's summary row.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and resets its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p24b
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p24b?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3072 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3072 node --test tests/phase24.upsert.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase24.upsert.test.js needs BASE_URL (your own server, e.g. http://localhost:3072)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase24.upsert.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to write import rows on handovers_dev — use a scratch database');

const prisma = require('../src/db');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/* ───────────────────────────── tiny API client (same shape as the other import suites) ───────────────────────────── */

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
  /** Multipart upload of an .xlsx buffer plus text fields. */
  async upload(path, buffer, fields = {}, filename = 'import.xlsx') {
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type: XLSX }), filename);
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    const res = await fetch(`${BASE}/api/v1${path}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: fd });
    return { status: res.status, body: await this.json(res), headers: res.headers };
  }
  async template(query) {
    const res = await fetch(`${BASE}/api/v1/import/template?${new URLSearchParams(query)}`, { headers: { Cookie: this.cookieHeader() } });
    return { status: res.status, headers: res.headers, buffer: res.status === 200 ? Buffer.from(await res.arrayBuffer()) : null };
  }
}

let adminPromise = null;
function admin() {
  if (!adminPromise) {
    adminPromise = (async () => {
      const c = new Client();
      const r = await c.req('POST', '/auth/login', { body: { username: 'admin', password: 'Admin#12345' } });
      assert.equal(r.status, 200, `login admin: ${JSON.stringify(r.body)}`);
      return c;
    })();
  }
  return adminPromise;
}

/* ───────────────────────────── workbook helpers ───────────────────────────── */

/** A one-sheet Data workbook: header row + rows, no styling — the shape a hand-made sheet has. */
async function makeWorkbook(headers, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.getRow(1).values = headers;
  rows.forEach((row, i) => ws.getRow(i + 2).values = row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Header texts of row 1 of a worksheet. */
function headersOf(ws) {
  const row = ws.getRow(1);
  const out = [];
  for (let i = 1; i <= row.cellCount; i += 1) out.push(row.getCell(i).text);
  return out;
}

async function loadWb(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb;
}

/* ───────────────────────────── fixtures ───────────────────────────── */

const PREFIX = 'P24 Upsert'; // every asset / employee this suite creates starts with this
const RUN = String(Date.now()).slice(-6);
const IMEI_BASE = String(Date.now()).slice(-9);
const imei = (i) => `355${IMEI_BASE}${String(i).padStart(3, '0')}`; // 15 digits, unique per run

/** Custom columns this suite gives to Chargers and Monitors (the seed has none: the owner adds them in Settings). */
const CHARGER_FIELDS = [
  { key: 'p24_wattage', label: 'P24 Wattage', type: 'number' },
  { key: 'p24_connector', label: 'P24 Connector', type: 'select', options: ['USB-C', 'Lightning', 'Micro-USB'] },
  { key: 'p24_fast_charge', label: 'P24 Fast charge', type: 'boolean' },
  { key: 'p24_cable_note', label: 'P24 Cable note', type: 'string' },
];
const MONITOR_FIELDS = [
  { key: 'p24_size_inch', label: 'P24 Size inch', type: 'number' },
  { key: 'p24_panel', label: 'P24 Panel', type: 'select', options: ['IPS', 'VA', 'OLED'] },
  { key: 'p24_speakers', label: 'P24 Speakers', type: 'boolean' },
  { key: 'p24_resolution', label: 'P24 Resolution', type: 'string' },
];

let phones; // seeded Phones
let chargers; // seeded Chargers (with the custom columns this suite adds)
let monitors; // seeded Monitors (idem)
let adminUser; // seeded admin user, for the assignment fixtures
let sofia; // seeded employee, for the assignment fixtures
let tr1;
let tr3;
let tr4;
const addedFieldIds = [];

async function category(name) {
  const a = await admin();
  const r = await a.req('GET', '/asset-categories?includeInactive=true');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const hit = r.body.flat.find((c) => c.name === name);
  assert.ok(hit, `seed category ${name}`);
  return hit;
}

/** Add the suite's custom columns to a category (idempotent: re-running reuses the same rows). */
async function ensureFields(categoryId, defs) {
  for (const [i, f] of defs.entries()) {
    const row = await prisma.assetCategoryField.upsert({
      where: { categoryId_key: { categoryId, key: f.key } },
      create: {
        categoryId,
        key: f.key,
        label: f.label,
        type: f.type ?? 'string',
        options: f.options,
        required: false,
        sortOrder: 500 + i,
      },
      update: { label: f.label, type: f.type ?? 'string', options: f.options },
    });
    addedFieldIds.push(row.id);
  }
}

/** All custom field definitions of a category, keyed by label (the template prints the label as the header). */
async function fieldsByLabel(categoryId) {
  const fields = await prisma.assetCategoryField.findMany({ where: { categoryId }, orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }] });
  return new Map(fields.map((f) => [f.label, f]));
}

/** The asset as the database holds it, custom values keyed by field key. */
async function readAsset(code) {
  const asset = await prisma.asset.findUnique({
    where: { code },
    include: {
      customValues: { include: { field: true } },
      phoneDetail: true,
      category: { select: { name: true } },
    },
  });
  assert.ok(asset, `asset ${code} exists`);
  asset.custom = Object.fromEntries(asset.customValues.map((v) => [v.field.key, v.value]));
  return asset;
}

async function cleanup() {
  // Order matters: the assignment / account / photo rows point at the asset without a cascade.
  const assets = await prisma.asset.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } });
  const ids = assets.map((a) => a.id);
  // Assets created with an explicit code but renamed by an update keep the prefix; the ones created by a sheet
  // whose name was changed before cleanup are caught by their serial / code too.
  const extra = await prisma.asset.findMany({
    where: { OR: [{ code: { startsWith: 'P24-' } }, { serialNumber: { startsWith: 'SN-P24-' } }] },
    select: { id: true },
  });
  const all = [...new Set([...ids, ...extra.map((a) => a.id)])];
  if (all.length) {
    // Children first: the timeline / item FKs have no cascade, and a photo or account points at the asset.
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assetId: { in: all } } });
    await prisma.assignmentItem.deleteMany({ where: { assetId: { in: all } } });
    await prisma.assignment.deleteMany({ where: { assetId: { in: all } } });
    await prisma.account.deleteMany({ where: { assetId: { in: all } } });
    await prisma.photo.deleteMany({ where: { assetId: { in: all } } });
    await prisma.asset.deleteMany({ where: { id: { in: all } } });
  }
  await prisma.employee.deleteMany({ where: { fullName: { startsWith: PREFIX } } });
  await prisma.auditLog.deleteMany({ where: { action: { in: ['import.apply', 'import.update'] } } });
}

before(async () => {
  const a = await admin();
  [phones, chargers, monitors] = await Promise.all([category('Phones'), category('Chargers'), category('Monitors')]);
  await ensureFields(chargers.id, CHARGER_FIELDS);
  await ensureFields(monitors.id, MONITOR_FIELDS);
  adminUser = await prisma.user.findFirst({ where: { username: 'admin' } });
  sofia = await prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } });
  assert.ok(adminUser && sofia, 'seeded admin user + Sofia exist');
  tr1 = await prisma.room.findUnique({ where: { code: 'TR1' } });
  tr3 = await prisma.room.findUnique({ where: { code: 'TR3' } });
  tr4 = await prisma.room.findUnique({ where: { code: 'TR4' } });
  assert.ok(tr1 && tr3 && tr4, 'seeded rooms TR1 / TR3 / TR4 exist');
  await cleanup();
});

after(async () => {
  await cleanup();
  if (addedFieldIds.length) await prisma.assetCategoryField.deleteMany({ where: { id: { in: addedFieldIds } } });
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. every base column, per type ───────────────────────────── */

test('assets — every base column lands on the created asset: name, serial, IMEI, condition, quantity, room, notes, code', async () => {
  const a = await admin();
  const code = `P24-BASE-${RUN}`;
  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'IMEI', 'Condition', 'Quantity', 'Room', 'Notes', 'Code'],
    [[`${PREFIX} Base Phone`, `SN-P24-BASE-${RUN}`, imei(1), 'NEW', 4, 'TR1', 'kırık ekran, TR1 rafı', code]],
  );

  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.data.columns.unknown, [], 'every header is known');
  assert.equal(preview.body.data.rows[0].action, 'create');
  assert.deepEqual(preview.body.data.summary, { rows: 1, willCreate: 1, willUpdate: 0, willRestore: 0, errors: 0, skipped: 0 });

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1);

  const asset = await readAsset(code);
  assert.equal(asset.code, code, 'the explicit Code column is used as given');
  assert.equal(asset.name, `${PREFIX} Base Phone`);
  assert.equal(asset.serialNumber, `SN-P24-BASE-${RUN}`);
  assert.equal(asset.condition, 'NEW');
  assert.equal(asset.qty, 4);
  assert.equal(asset.roomId, tr1.id);
  assert.equal(asset.notes, 'kırık ekran, TR1 rafı');
  assert.equal(asset.phoneDetail.imei, imei(1));
  assert.equal(asset.status, 'AVAILABLE');
  assert.equal(asset.categoryId, phones.id);
});

test('employees — every base column lands on the created employee: name, department, room, phone, e-mail, status, notes', async () => {
  const a = await admin();
  const fullName = `${PREFIX} Person ${RUN}`;
  const sheet = await makeWorkbook(
    ['Full name*', 'Department*', 'Room', 'Phone', 'Internal email', 'Status', 'Notes'],
    [[fullName, 'Call Center', 'TR3', '+90 555 999 88 77', `p24.${RUN}@clinic.local`, 'ON_LEAVE', 'izinli']],
  );

  const applied = await a.upload('/import/apply', sheet, { type: 'employees' });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1);

  const dept = await prisma.departmentTeam.findFirst({ where: { name: 'Call Center' } });
  const employee = await prisma.employee.findFirst({ where: { fullName } });
  assert.ok(employee, 'the employee exists');
  assert.equal(employee.departmentTeamId, dept.id);
  assert.equal(employee.roomId, tr3.id);
  assert.equal(employee.phoneContact, '+90 555 999 88 77');
  assert.equal(employee.internalEmail, `p24.${RUN}@clinic.local`);
  assert.equal(employee.status, 'ON_LEAVE');
  assert.equal(employee.notes, 'izinli');
});

/* ───────────────────────────── 2. every custom field of Chargers and Monitors ───────────────────────────── */

test('Chargers — the template prints every custom column, the first import fills them all, the second updates them', async () => {
  const a = await admin();
  const labelByKey = await fieldsByLabel(chargers.id);
  const labels = CHARGER_FIELDS.map((f) => f.label);

  // The template itself lists the custom columns, so the owner's sheet has the right headers.
  const tpl = await a.template({ type: 'assets', categoryId: chargers.id, lang: 'en' });
  assert.equal(tpl.status, 200, 'template downloads');
  assert.deepEqual(headersOf((await loadWb(tpl.buffer)).getWorksheet('Data')), ['Name*', 'Serial number', 'IMEI', 'Condition', 'Quantity', 'Room', 'Notes', ...labels]);

  // ── first import: everything filled ──
  const headers = ['Name*', 'Serial number', 'Condition', 'Quantity', 'Room', 'Notes', ...labels];
  const serial = `SN-P24-CHG-${RUN}`;
  const first = await makeWorkbook(headers, [
    [`${PREFIX} Charger A`, serial, 'GOOD', 1, 'TR1', 'ilk kayıt', 65, 'USB-C', 'yes', '1.5 m'],
  ]);
  const preview = await a.upload('/import/preview', first, { type: 'assets', categoryId: chargers.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.data.columns.unknown, [], 'every custom header is matched');
  assert.equal(preview.body.data.rows[0].action, 'create');
  assert.deepEqual(preview.body.data.rows[0].values.customFields, {
    p24_wattage: 65,
    p24_connector: 'USB-C',
    p24_fast_charge: true,
    p24_cable_note: '1.5 m',
  });

  const applied = await a.upload('/import/apply', first, { type: 'assets', categoryId: chargers.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1);
  const created = await prisma.asset.findFirst({ where: { serialNumber: serial }, select: { code: true } });
  assert.ok(created, 'the charger exists');
  const beforeUpdate = await readAsset(created.code);
  assert.match(beforeUpdate.code, /^CHG-\d{6}$/, 'codes come from the category prefix');
  assert.equal(beforeUpdate.categoryId, chargers.id);
  assert.equal(beforeUpdate.name, `${PREFIX} Charger A`);
  assert.equal(beforeUpdate.condition, 'GOOD');
  assert.equal(beforeUpdate.qty, 1);
  assert.equal(beforeUpdate.roomId, tr1.id);
  assert.equal(beforeUpdate.notes, 'ilk kayıt');
  assert.deepEqual(beforeUpdate.custom, { p24_wattage: 65, p24_connector: 'USB-C', p24_fast_charge: true, p24_cable_note: '1.5 m' });

  // ── second import: same sheet, every value changed → one update, no duplicate ──
  const second = await makeWorkbook(headers, [
    [`${PREFIX} Charger A v2`, serial, 'FAIR', 3, 'TR4', 'ikinci kayıt', 30, 'Lightning', 'no', '2 m'],
  ]);
  const preview2 = await a.upload('/import/preview', second, { type: 'assets', categoryId: chargers.id });
  assert.equal(preview2.status, 200, JSON.stringify(preview2.body));
  const row2 = preview2.body.data.rows[0];
  assert.equal(row2.action, 'update', JSON.stringify(row2));
  assert.equal(row2.matchedBy, 'serialNumber', 'no Code column: the serial number identifies the charger');
  assert.equal(row2.asset.code, created.code);
  assert.equal(row2.asset.status, 'AVAILABLE');
  assert.equal(row2.restore, false);
  assert.deepEqual(preview2.body.data.summary, { rows: 1, willCreate: 0, willUpdate: 1, willRestore: 0, errors: 0, skipped: 0 });
  for (const key of ['name', 'serialNumber', 'condition', 'qty', 'roomId', 'notes', ...labels.map((l) => labelByKey.get(l).key)]) {
    assert.ok(row2.fields.includes(key), `the update writes ${key}: ${JSON.stringify(row2.fields)}`);
  }

  const applied2 = await a.upload('/import/apply', second, { type: 'assets', categoryId: chargers.id });
  assert.equal(applied2.status, 200, JSON.stringify(applied2.body));
  assert.deepEqual({
    created: applied2.body.data.created,
    updated: applied2.body.data.updated,
    restored: applied2.body.data.restored,
    skipped: applied2.body.data.skipped,
    errors: applied2.body.data.errors,
  }, { created: 0, updated: 1, restored: 0, skipped: [], errors: [] });

  const afterUpdate = await readAsset(created.code);
  assert.equal(afterUpdate.id, beforeUpdate.id, 'the same row was refreshed — no duplicate');
  assert.equal(afterUpdate.code, created.code, 'a code is never changed by an import');
  assert.equal(afterUpdate.name, `${PREFIX} Charger A v2`);
  assert.equal(afterUpdate.serialNumber, serial);
  assert.equal(afterUpdate.condition, 'FAIR');
  assert.equal(afterUpdate.qty, 3);
  assert.equal(afterUpdate.roomId, tr4.id);
  assert.equal(afterUpdate.notes, 'ikinci kayıt');
  assert.deepEqual(afterUpdate.custom, { p24_wattage: 30, p24_connector: 'Lightning', p24_fast_charge: false, p24_cable_note: '2 m' });
  assert.equal(await prisma.asset.count({ where: { serialNumber: serial } }), 1, 'exactly one charger with that serial');
});

test('Monitors — every custom field lands, and a second import by Code updates every value without duplicating', async () => {
  const a = await admin();
  const labelByKey = await fieldsByLabel(monitors.id);
  const labels = MONITOR_FIELDS.map((f) => f.label);
  const code = `P24-MON-${RUN}`;
  const serial = `SN-P24-MON-${RUN}`;

  const tpl = await a.template({ type: 'assets', categoryId: monitors.id, lang: 'en' });
  assert.equal(tpl.status, 200);
  const tplHeaders = headersOf((await loadWb(tpl.buffer)).getWorksheet('Data'));
  for (const label of labels) assert.ok(tplHeaders.includes(label), `the Monitors template prints "${label}"`);

  const headers = ['Name*', 'Serial number', 'Condition', 'Quantity', 'Room', 'Notes', 'Code', ...labels];
  const first = await makeWorkbook(headers, [
    [`${PREFIX} Monitor A`, serial, 'NEW', 1, 'TR1', 'duvarda', code, 27, 'IPS', 'yes', '2560x1440'],
  ]);
  const applied = await a.upload('/import/apply', first, { type: 'assets', categoryId: monitors.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1, JSON.stringify(applied.body.data));

  const created = await readAsset(code);
  assert.equal(created.categoryId, monitors.id);
  assert.equal(created.name, `${PREFIX} Monitor A`);
  assert.equal(created.serialNumber, serial);
  assert.equal(created.condition, 'NEW');
  assert.equal(created.qty, 1);
  assert.equal(created.roomId, tr1.id);
  assert.equal(created.notes, 'duvarda');
  assert.deepEqual(created.custom, { p24_size_inch: 27, p24_panel: 'IPS', p24_speakers: true, p24_resolution: '2560x1440' });

  // Same sheet, every value changed — matched by the explicit Code column this time.
  const second = await makeWorkbook(headers, [
    [`${PREFIX} Monitor A v2`, serial, 'POOR', 2, 'TR3', 'depoda', code, 24, 'VA', 'no', '1920x1080'],
  ]);
  const preview = await a.upload('/import/preview', second, { type: 'assets', categoryId: monitors.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const row = preview.body.data.rows[0];
  assert.equal(row.action, 'update', JSON.stringify(row));
  assert.equal(row.matchedBy, 'code', 'the Code column decides the match first');
  assert.deepEqual(row.asset, { id: created.id, code, name: `${PREFIX} Monitor A`, status: 'AVAILABLE', condition: 'NEW' });
  for (const label of labels) assert.ok(row.fields.includes(labelByKey.get(label).key), `the update writes ${labelByKey.get(label).key}`);

  const applied2 = await a.upload('/import/apply', second, { type: 'assets', categoryId: monitors.id });
  assert.equal(applied2.status, 200, JSON.stringify(applied2.body));
  assert.equal(applied2.body.data.created, 0);
  assert.equal(applied2.body.data.updated, 1);

  const updated = await readAsset(code);
  assert.equal(updated.id, created.id);
  assert.equal(updated.name, `${PREFIX} Monitor A v2`);
  assert.equal(updated.condition, 'POOR');
  assert.equal(updated.qty, 2);
  assert.equal(updated.roomId, tr3.id);
  assert.equal(updated.notes, 'depoda');
  assert.deepEqual(updated.custom, { p24_size_inch: 24, p24_panel: 'VA', p24_speakers: false, p24_resolution: '1920x1080' });
  assert.equal(await prisma.asset.count({ where: { categoryId: monitors.id, code } }), 1, 'still one monitor');
});

/* ───────────────────────────── 3. preview classification, match order ───────────────────────────── */

test('preview classifies 1 create + 1 update: the new row has no match, the existing one reports its asset, matcher and fields', async () => {
  const a = await admin();
  const existing = await prisma.asset.create({
    data: { code: `P24-PRE-${RUN}`, categoryId: phones.id, name: `${PREFIX} Preview Existing`, serialNumber: `SN-P24-PRE-${RUN}`, condition: 'GOOD' },
  });

  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'Condition', 'Room', 'Notes'],
    [
      [`${PREFIX} Preview New`, `SN-P24-PRE-NEW-${RUN}`, 'NEW', 'TR1', 'yeni'],
      [`${PREFIX} Preview Updated`, `SN-P24-PRE-${RUN}`, 'FAIR', 'TR4', 'güncellendi'],
    ],
  );
  const r = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { rows, summary } = r.body.data;
  assert.deepEqual(summary, { rows: 2, willCreate: 1, willUpdate: 1, willRestore: 0, errors: 0, skipped: 0 });
  assert.deepEqual(rows.map((x) => x.action), ['create', 'update']);
  assert.equal(rows[0].asset, undefined, 'a create has no target');
  assert.deepEqual(rows[1].asset, { id: existing.id, code: existing.code, name: `${PREFIX} Preview Existing`, status: 'AVAILABLE', condition: 'GOOD' });
  assert.equal(rows[1].matchedBy, 'serialNumber');
  assert.equal(rows[1].restore, false);
  assert.deepEqual(rows[1].fields, ['name', 'serialNumber', 'condition', 'roomId', 'notes']);

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1);
  assert.equal(applied.body.data.updated, 1);
  const updated = await readAsset(existing.code);
  assert.equal(updated.name, `${PREFIX} Preview Updated`);
  assert.equal(updated.condition, 'FAIR');
  assert.equal(updated.roomId, tr4.id);
  assert.equal(updated.notes, 'güncellendi');
  assert.equal(updated.serialNumber, `SN-P24-PRE-${RUN}`);
});

test('match order is code → serialNumber → imei: an explicit code wins over the serial, a serial over the IMEI', async () => {
  const a = await admin();
  const mk = (code, serialNumber, imeiValue) =>
    prisma.asset.create({
      data: {
        code,
        categoryId: phones.id,
        name: `${PREFIX} Order ${code}`,
        serialNumber,
        condition: 'GOOD',
        ...(imeiValue ? { phoneDetail: { create: { imei: imeiValue } } } : {}),
      },
    });
  const byCode = await mk(`P24-ORD-1-${RUN}`, `SN-P24-ORD-1-${RUN}`, imei(21));
  const bySerial = await mk(`P24-ORD-2-${RUN}`, `SN-P24-ORD-2-${RUN}`, imei(22));
  const byImei = await mk(`P24-ORD-3-${RUN}`, null, imei(23));

  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'IMEI', 'Code'],
    [
      // The code says asset 1; the serial is brand new and the IMEI belongs to nobody — the code decides.
      [`${PREFIX} Order A`, `SN-P24-ORD-NEW-${RUN}`, imei(24), `P24-ORD-1-${RUN}`],
      // No code: the serial finds asset 2.
      [`${PREFIX} Order B`, `SN-P24-ORD-2-${RUN}`, '', ''],
      // No code, no serial: the IMEI finds asset 3.
      [`${PREFIX} Order C`, '', imei(23), ''],
    ],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const rows = preview.body.data.rows;
  assert.deepEqual(rows.map((x) => x.action), ['update', 'update', 'update'], JSON.stringify(rows));
  assert.deepEqual(rows.map((x) => x.asset.code), [byCode.code, bySerial.code, byImei.code]);
  assert.deepEqual(rows.map((x) => x.matchedBy), ['code', 'serialNumber', 'imei']);

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual([applied.body.data.created, applied.body.data.updated], [0, 3]);

  const after1 = await readAsset(byCode.code);
  assert.equal(after1.name, `${PREFIX} Order A`);
  assert.equal(after1.serialNumber, `SN-P24-ORD-NEW-${RUN}`, 'the sheet serial is written');
  assert.equal(after1.phoneDetail.imei, imei(21), 'the IMEI is match-only — never rewritten by an update');
  assert.equal((await readAsset(bySerial.code)).name, `${PREFIX} Order B`);
  const after3 = await readAsset(byImei.code);
  assert.equal(after3.name, `${PREFIX} Order C`);
  assert.equal(after3.phoneDetail.imei, imei(23));
  assert.equal(await prisma.asset.count({ where: { categoryId: phones.id, code: { startsWith: `P24-ORD-` } } }), 3, 'nothing was duplicated');
});

/* ───────────────────────────── 4. archived assets + restoreArchived ───────────────────────────── */

test('an archived asset is still an update: values refresh with DISPOSED kept, and restoreArchived brings it back as AVAILABLE', async () => {
  const a = await admin();
  const code = `P24-ARCH-${RUN}`;
  const serial = `SN-P24-ARCH-${RUN}`;
  await prisma.asset.create({
    data: { code, categoryId: phones.id, name: `${PREFIX} Archived Old`, serialNumber: serial, condition: 'DISPOSED', status: 'DISPOSED', notes: 'arşivde' },
  });

  const headers = ['Name*', 'Serial number', 'Condition', 'Quantity', 'Room', 'Notes'];
  const sheet = await makeWorkbook(headers, [[`${PREFIX} Archived Fresh`, serial, 'FAIR', 2, 'TR4', 'geri geldi']]);

  // ── default: the row updates the archived asset, status and condition stay DISPOSED ──
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const row = preview.body.data.rows[0];
  assert.equal(row.action, 'update', JSON.stringify(row));
  assert.equal(row.asset.status, 'DISPOSED', 'an archived asset is still matched');
  assert.equal(row.restore, false);
  assert.equal(preview.body.data.summary.willRestore, 0);

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual([applied.body.data.created, applied.body.data.updated, applied.body.data.restored], [0, 1, 0]);
  const stillArchived = await readAsset(code);
  assert.equal(stillArchived.name, `${PREFIX} Archived Fresh`, 'the other fields refresh');
  assert.equal(stillArchived.notes, 'geri geldi');
  assert.equal(stillArchived.qty, 2);
  assert.equal(stillArchived.condition, 'DISPOSED', 'an import never resurrects an asset on its own');
  assert.equal(stillArchived.status, 'DISPOSED');

  // ── restoreArchived: the preview says how many come back, the apply flips it to AVAILABLE with the sheet condition ──
  const preview2 = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id, restoreArchived: 'true' });
  assert.equal(preview2.status, 200, JSON.stringify(preview2.body));
  assert.equal(preview2.body.data.rows[0].restore, true);
  assert.equal(preview2.body.data.summary.willRestore, 1);

  const restored = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id, restoreArchived: 'true' });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual([restored.body.data.created, restored.body.data.updated, restored.body.data.restored], [0, 1, 1]);
  const back = await readAsset(code);
  assert.equal(back.status, 'AVAILABLE');
  assert.equal(back.condition, 'FAIR', 'the sheet condition is written on restore');
  assert.equal(back.code, code, 'the code is untouched');
});

/* ───────────────────────────── 5. matchExisting: reject keeps the old refusal ───────────────────────────── */

test("matchExisting: 'reject' keeps today's behaviour — an existing code or serial is a row error and nothing is written", async () => {
  const a = await admin();
  const asset = await prisma.asset.create({
    data: { code: `P24-REJ-${RUN}`, categoryId: phones.id, name: `${PREFIX} Reject Old`, serialNumber: `SN-P24-REJ-${RUN}`, condition: 'GOOD' },
  });

  const byCode = await makeWorkbook(['Name*', 'Code'], [[`${PREFIX} Reject New`, asset.code]]);
  const preview = await a.upload('/import/preview', byCode, { type: 'assets', categoryId: phones.id, matchExisting: 'reject' });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.data.rows[0].action, 'error');
  assert.equal(preview.body.data.rows[0].errors[0].key, 'importCodeExists');
  assert.deepEqual(preview.body.data.summary, { rows: 1, willCreate: 0, willUpdate: 0, willRestore: 0, errors: 1, skipped: 0 });

  const applied = await a.upload('/import/apply', byCode, { type: 'assets', categoryId: phones.id, matchExisting: 'reject' });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual([applied.body.data.created, applied.body.data.updated], [0, 0]);
  assert.deepEqual(applied.body.data.errors.map((e) => e.row), [2]);
  assert.equal((await readAsset(asset.code)).name, `${PREFIX} Reject Old`, 'nothing was written');

  // The serial path refuses too (an import that should never touch existing rows must not create a duplicate).
  const bySerial = await makeWorkbook(['Name*', 'Serial number'], [[`${PREFIX} Reject Duplicate`, `SN-P24-REJ-${RUN}`]]);
  const preview2 = await a.upload('/import/preview', bySerial, { type: 'assets', categoryId: phones.id, matchExisting: 'reject' });
  assert.equal(preview2.status, 200, JSON.stringify(preview2.body));
  assert.equal(preview2.body.data.rows[0].action, 'error');
  assert.match(preview2.body.data.rows[0].errors[0].message, /already belongs to asset P24-REJ-/);
  assert.equal(await prisma.asset.count({ where: { serialNumber: `SN-P24-REJ-${RUN}` } }), 1, 'no duplicate was created');
});

/* ───────────────────────────── 6. an update touches nothing else ───────────────────────────── */

test('an update never touches the code, the IMEI, the photos, the account, the assignment or its history', async () => {
  const a = await admin();
  const code = `P24-LIVE-${RUN}`;
  const asset = await prisma.asset.create({
    data: {
      code,
      categoryId: phones.id,
      name: `${PREFIX} Live Old`,
      serialNumber: `SN-P24-LIVE-${RUN}`,
      condition: 'GOOD',
      status: 'ASSIGNED',
      currentHolderEmployeeId: sofia.id,
      notes: 'eski not',
    },
  });
  await prisma.phoneDetail.create({ data: { assetId: asset.id, imei: imei(31) } });
  const photo = await prisma.photo.create({
    data: { assetId: asset.id, type: 'FRONT', fileName: 'front.jpg', path: '/tmp/p24-front.jpg', mimeType: 'image/jpeg', sizeBytes: 1234 },
  });
  const account = await prisma.account.create({
    data: { kind: 'BITRIX', identifier: `p24-${RUN}@clinic.bitrix24.com`, passwordEnc: 'v1:test', assetId: asset.id },
  });
  const assignment = await prisma.assignment.create({
    data: {
      assignmentCode: `P24-ASG-${RUN}`,
      type: 'PHONE',
      employeeId: sofia.id,
      assetId: asset.id,
      status: 'ACTIVE',
      assignedAt: new Date(),
      createdById: adminUser.id,
    },
  });
  const item = await prisma.assignmentItem.create({
    data: { assignmentId: assignment.id, assetId: asset.id, role: 'PRIMARY', conditionAtHandover: 'GOOD', isActive: true },
  });
  const entry = await prisma.assignmentTimelineEntry.create({
    data: {
      assignmentId: assignment.id,
      assetId: asset.id,
      employeeId: sofia.id,
      eventType: 'ASSIGNED',
      snapshot: { condition: 'GOOD' },
      createdById: adminUser.id,
    },
  });

  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'IMEI', 'Condition', 'Quantity', 'Room', 'Notes'],
    [[`${PREFIX} Live New`, `SN-P24-LIVE-${RUN}`, imei(32), 'POOR', 7, 'TR4', 'yeni not']],
  );
  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual([applied.body.data.created, applied.body.data.updated], [0, 1]);

  const after = await readAsset(code);
  assert.equal(after.code, code, 'the code is never changed');
  assert.equal(after.name, `${PREFIX} Live New`);
  assert.equal(after.notes, 'yeni not');
  assert.equal(after.condition, 'POOR');
  assert.equal(after.qty, 7);
  assert.equal(after.roomId, tr4.id);
  assert.equal(after.status, 'ASSIGNED', 'an asset inside an active handover keeps its status');
  assert.equal(after.currentHolderEmployeeId, sofia.id);
  assert.equal(after.phoneDetail.imei, imei(31), 'the sheet IMEI is not written by an update');

  assert.equal(await prisma.photo.count({ where: { id: photo.id, assetId: asset.id } }), 1, 'the photo is untouched');
  const accountAfter = await prisma.account.findUnique({ where: { id: account.id } });
  assert.equal(accountAfter.assetId, asset.id);
  assert.equal(accountAfter.isActive, true);
  const assignmentAfter = await prisma.assignment.findUnique({ where: { id: assignment.id }, include: { items: true, timelineEntries: true } });
  assert.equal(assignmentAfter.status, 'ACTIVE');
  assert.equal(assignmentAfter.items.length, 1);
  assert.equal(assignmentAfter.items[0].id, item.id);
  assert.equal(assignmentAfter.items[0].isActive, true);
  assert.equal(assignmentAfter.timelineEntries.length, 1);
  assert.equal(assignmentAfter.timelineEntries[0].id, entry.id);

  // The sheet says DISPOSED on an asset that is inside an active handover: refused, as the archive button does.
  const dispose = await makeWorkbook(['Name*', 'Serial number', 'Condition'], [[`${PREFIX} Live New`, `SN-P24-LIVE-${RUN}`, 'DISPOSED']]);
  const refused = await a.upload('/import/preview', dispose, { type: 'assets', categoryId: phones.id });
  assert.equal(refused.status, 200, JSON.stringify(refused.body));
  assert.equal(refused.body.data.rows[0].action, 'error');
  assert.match(refused.body.data.rows[0].errors[0].message, /active assignment/);
  assert.equal((await readAsset(code)).status, 'ASSIGNED', 'the refused row changed nothing');
});

/* ───────────────────────────── 7. an IMEI cannot move; an empty cell never blanks ───────────────────────────── */

test("an IMEI that belongs to ANOTHER asset is a row error, even with an explicit Code — an import never moves an IMEI", async () => {
  const a = await admin();
  const one = await prisma.asset.create({
    data: {
      code: `P24-IMEI-1-${RUN}`,
      categoryId: phones.id,
      name: `${PREFIX} Imei One`,
      serialNumber: `SN-P24-IMEI-1-${RUN}`,
      condition: 'GOOD',
      phoneDetail: { create: { imei: imei(41) } },
    },
  });
  await prisma.asset.create({
    data: {
      code: `P24-IMEI-2-${RUN}`,
      categoryId: phones.id,
      name: `${PREFIX} Imei Two`,
      condition: 'GOOD',
      phoneDetail: { create: { imei: imei(42) } },
    },
  });

  const sheet = await makeWorkbook(['Name*', 'Code', 'IMEI'], [[`${PREFIX} Imei One v2`, one.code, imei(42)]]);
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.data.rows[0].action, 'error', JSON.stringify(preview.body.data.rows[0]));
  assert.equal(preview.body.data.rows[0].errors[0].column, 'IMEI');
  assert.match(preview.body.data.rows[0].errors[0].message, /already belongs to asset P24-IMEI-2-/);

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual([applied.body.data.created, applied.body.data.updated], [0, 0]);
  assert.equal((await readAsset(one.code)).phoneDetail.imei, imei(41), 'the IMEI did not move');
});

test('an empty cell never blanks a stored value: the update writes only what the sheet fills', async () => {
  const a = await admin();
  const code = `P24-EMPTY-${RUN}`;
  await prisma.asset.create({
    data: {
      code,
      categoryId: phones.id,
      name: `${PREFIX} Empty Old`,
      serialNumber: `SN-P24-EMPTY-${RUN}`,
      condition: 'DAMAGED',
      qty: 12,
      roomId: tr1.id,
      notes: 'silme — bu not kalmalı',
    },
  });

  // The sheet identifies the asset by its Code and leaves Serial / Condition / Quantity / Room / Notes empty on
  // purpose — an empty cell is "no information", not "reset to the default".
  const sheet = await makeWorkbook(
    ['Name*', 'Code', 'Serial number', 'Condition', 'Quantity', 'Room', 'Notes'],
    [[`${PREFIX} Empty New`, code, '', '', '', '', '']],
  );
  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.updated, 1, JSON.stringify(applied.body.data));

  const after = await readAsset(code);
  assert.equal(after.name, `${PREFIX} Empty New`, 'the filled cell is written');
  assert.equal(after.serialNumber, `SN-P24-EMPTY-${RUN}`, 'the empty serial cell kept the stored serial');
  assert.equal(after.condition, 'DAMAGED', 'an empty condition is not the create default GOOD');
  assert.equal(after.qty, 12, 'an empty quantity is not the create default 1');
  assert.equal(after.roomId, tr1.id, 'the room was kept');
  assert.equal(after.notes, 'silme — bu not kalmalı', 'the note was kept');
});

/* ───────────────────────────── 8. audit + skipped rows ───────────────────────────── */

test('every changed asset gets its own import.update audit row, and the route writes the summary', async () => {
  const a = await admin();
  const asset1 = await prisma.asset.create({
    data: { code: `P24-AUD-1-${RUN}`, categoryId: phones.id, name: `${PREFIX} Audit One`, serialNumber: `SN-P24-AUD-1-${RUN}`, condition: 'GOOD' },
  });
  const asset2 = await prisma.asset.create({
    data: { code: `P24-AUD-2-${RUN}`, categoryId: phones.id, name: `${PREFIX} Audit Two`, serialNumber: `SN-P24-AUD-2-${RUN}`, condition: 'GOOD' },
  });
  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'Notes'],
    [
      [`${PREFIX} Audit One v2`, `SN-P24-AUD-1-${RUN}`, 'bir'],
      [`${PREFIX} Audit Two v2`, `SN-P24-AUD-2-${RUN}`, 'iki'],
    ],
  );
  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.updated, 2);

  for (const [asset, notes] of [[asset1, 'bir'], [asset2, 'iki']]) {
    const rows = await prisma.auditLog.findMany({ where: { action: 'import.update', targetId: asset.id } });
    assert.equal(rows.length, 1, `exactly one audit row for ${asset.code}`);
    assert.equal(rows[0].targetType, 'Asset');
    assert.equal(rows[0].actorId, adminUser.id, 'the actor is the signed-in admin');
    assert.equal(rows[0].meta.code, asset.code);
    assert.equal(rows[0].meta.matchedBy, 'serialNumber');
    assert.equal(rows[0].meta.restored, false);
    assert.deepEqual(rows[0].meta.fields, ['name', 'serialNumber', 'notes']);
    assert.equal((await readAsset(asset.code)).notes, notes);
  }

  const summary = await prisma.auditLog.findFirst({ where: { action: 'import.apply' }, orderBy: { createdAt: 'desc' } });
  assert.ok(summary, 'the summary audit row is written');
  assert.equal(summary.meta.updated, 2);
  assert.equal(summary.meta.created, 0);
  assert.equal(summary.meta.matchExisting, 'update');
});

test('a row that repeats an earlier row of the same file is skipped — it is never applied twice', async () => {
  const a = await admin();
  const serial = `SN-P24-DUP-${RUN}`;
  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'Notes'],
    [
      [`${PREFIX} Dup First`, serial, 'ilk'],
      [`${PREFIX} Dup Second`, serial, 'ikinci'], // same serial twice: the first row owns it
    ],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.data.rows.map((x) => x.action), ['create', 'skipped']);
  assert.match(preview.body.data.rows[1].reason, /appears twice in this file \(row 2\)/);
  assert.deepEqual(preview.body.data.summary, { rows: 2, willCreate: 1, willUpdate: 0, willRestore: 0, errors: 0, skipped: 1 });

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1);
  assert.equal(applied.body.data.skipped.length, 1);
  assert.equal(applied.body.data.skipped[0].row, 3);
  const made = await prisma.asset.findMany({ where: { serialNumber: serial } });
  assert.equal(made.length, 1, 'the repeated row created nothing');
  assert.equal(made[0].notes, 'ilk');
});
