'use strict';
/**
 * Phase 24 — card BE-24C (docs/PHASE_24_IMPORT_COLUMNS.md §3): the phone record's own columns.
 *
 * The owner's workbook ends its Phones sheet with a `Color` column, and the importer mapped only the IMEI: `Color`,
 * `Model`, `Make` and `Storage` matched no column at all and were dropped without a word. This suite proves, end to
 * end over the real API, that:
 *
 *   - a phone sheet's `Color` / `Model` / `Make` / `Storage` land on `phoneDetail` (color / model / make / storage)
 *     when the row creates the asset;
 *   - the Turkish and Arabic spellings of the same columns (`Renk` / `Marka` / `Hafıza`, `اللون` / `الطراز` /
 *     `الماركة` / `السعة`) land in the same place;
 *   - re-importing the same row with a changed colour UPDATES the phone record in place — the IMEI is never
 *     rewritten and no second asset/phone record appears;
 *   - a phone column that is present but EMPTY means "not provided": an update keeps the stored value instead of
 *     blanking it;
 *   - the very same headers on a Monitors sheet are reported as ignored columns (`columns.unknown`) and no phone
 *     detail is written for the monitor — the phone columns only exist on a phone category;
 *   - a phone value with no IMEI (and no existing phone record) is a WARNING on the row, not a refusal: the asset is
 *     still imported, the phone detail simply cannot exist yet (PhoneDetail.imei is required) and the preview/apply
 *     say so instead of dropping the value silently.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and resets its own rows through Prisma, so the file can be run
 * twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   node /path/to/mkdb.cjs p24c
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p24c?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3073 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3073 node --test tests/phase24.phonefields.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase24.phonefields.test.js needs BASE_URL (your own server, e.g. http://localhost:3073)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase24.phonefields.test.js needs DATABASE_URL (your own scratch database)');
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
  rows.forEach((row, i) => (ws.getRow(i + 2).values = row));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* ───────────────────────────── fixtures ───────────────────────────── */

const PREFIX = 'P24 PhoneFields'; // every asset this suite creates starts with this
const RUN = String(Date.now()).slice(-6);
const IMEI_BASE = String(Date.now()).slice(-9);
const imei = (i) => `357${IMEI_BASE}${String(i).padStart(3, '0')}`; // 15 digits, unique per run

let phones; // seeded Phones — the category that carries phoneDetail
let monitors; // seeded Monitors — a category that does not
let printers; // seeded Printers — has its OWN "Model" custom column
let headphones; // seeded Headphones — its name contains "phone" but it carries no phoneDetail

async function category(name) {
  const a = await admin();
  const r = await a.req('GET', '/asset-categories?includeInactive=true');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const hit = r.body.flat.find((c) => c.name === name);
  assert.ok(hit, `seed category ${name}`);
  return hit;
}

/** The asset row as the database holds it — phoneDetail and custom values included. */
async function readAsset(code) {
  const asset = await prisma.asset.findUnique({
    where: { code },
    include: { phoneDetail: true, customValues: { include: { field: true } } },
  });
  assert.ok(asset, `asset ${code} exists`);
  asset.custom = Object.fromEntries(asset.customValues.map((v) => [v.field.key, v.value]));
  return asset;
}

const phoneOf = (asset) => asset.phoneDetail;

async function cleanup() {
  await prisma.asset.deleteMany({ where: { OR: [{ name: { startsWith: PREFIX } }, { code: { startsWith: 'P24C-' } }] } });
  await prisma.auditLog.deleteMany({ where: { action: { in: ['import.apply', 'import.update'] } } });
}

before(async () => {
  [phones, monitors, printers, headphones] = await Promise.all([
    category('Phones'),
    category('Monitors'),
    category('Printers'),
    category('Headphones'),
  ]);
  await cleanup();
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. create: the phone record gets the sheet's columns ───────────────────────────── */

test('a phone sheet: Color / Model / Make / Storage land on the created asset\'s phoneDetail', async () => {
  const a = await admin();
  const code = `P24C-PHN-${RUN}`;
  const serial = `SN-P24C-${RUN}`;
  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'IMEI', 'Color', 'Model', 'Make', 'Storage', 'Condition', 'Code'],
    [[`${PREFIX} Phone A`, serial, imei(1), 'Black', 'Galaxy A12', 'Samsung', '64 GB', 'NEW', code]],
  );

  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const { rows, columns, summary } = preview.body.data;
  assert.deepEqual(columns.unknown, [], 'Color / Model / Make / Storage are known headers on a phone sheet');
  for (const header of ['Color', 'Model', 'Make', 'Storage']) assert.ok(columns.matched.includes(header), `matched ${header}`);
  assert.equal(summary.rows, 1);
  assert.equal(rows[0].action, 'create', JSON.stringify(rows[0]));
  // The preview shows the phone values it read, keyed by the PhoneDetail column they will write.
  assert.deepEqual(rows[0].values.phone, { color: 'Black', model: 'Galaxy A12', make: 'Samsung', storage: '64 GB' });

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1, JSON.stringify(applied.body.data));

  const asset = await readAsset(code);
  const phone = phoneOf(asset);
  assert.ok(phone, 'the phone record exists');
  assert.equal(phone.imei, imei(1));
  assert.equal(phone.color, 'Black');
  assert.equal(phone.model, 'Galaxy A12');
  assert.equal(phone.make, 'Samsung');
  assert.equal(phone.storage, '64 GB');

  // The same values reach the client through the asset API (what the /phones page reads).
  const api = await a.req('GET', `/assets/${asset.id}`);
  assert.equal(api.status, 200, JSON.stringify(api.body));
  assert.deepEqual(api.body.data.phoneDetail, {
    imei: imei(1),
    model: 'Galaxy A12',
    make: 'Samsung',
    color: 'Black',
    storage: '64 GB',
  });
});

/* ───────────────────────────── 2. update: a changed colour refreshes the phone record ───────────────────────────── */

test('re-importing the same row with a changed colour updates phoneDetail in place — the IMEI is never rewritten', async () => {
  const a = await admin();
  const code = `P24C-UPD-${RUN}`;
  const serial = `SN-P24C-UPD-${RUN}`;
  const first = await makeWorkbook(
    ['Name*', 'Serial number', 'IMEI', 'Color', 'Model', 'Make', 'Storage', 'Code'],
    [[`${PREFIX} Phone B`, serial, imei(2), 'Black', 'Galaxy A12', 'Samsung', '64 GB', code]],
  );
  const created = await a.upload('/import/apply', first, { type: 'assets', categoryId: phones.id });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.data.created, 1, JSON.stringify(created.body.data));
  const before = await readAsset(code);
  assert.equal(phoneOf(before).color, 'Black');

  // Same code, new colour/model/storage; the Make column is present but EMPTY (an update keeps the stored make).
  const second = await makeWorkbook(
    ['Code', 'Name*', 'Color', 'Model', 'Make', 'Storage'],
    [[code, `${PREFIX} Phone B`, 'White', 'Galaxy A13', '', '128 GB']],
  );
  const preview = await a.upload('/import/preview', second, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const row = preview.body.data.rows[0];
  assert.equal(row.action, 'update', JSON.stringify(row));
  assert.equal(row.matchedBy, 'code');
  assert.equal(row.asset.id, before.id);
  assert.deepEqual(row.fields, ['name', 'phone.color', 'phone.model', 'phone.storage'], 'the plan names the phone cells it writes');
  assert.deepEqual(row.values.phone, { color: 'White', model: 'Galaxy A13', storage: '128 GB' });

  const applied = await a.upload('/import/apply', second, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(
    { created: applied.body.data.created, updated: applied.body.data.updated, errors: applied.body.data.errors },
    { created: 0, updated: 1, errors: [] },
  );

  const after = await readAsset(code);
  assert.equal(after.id, before.id, 'the same asset was refreshed — no duplicate');
  assert.equal(await prisma.asset.count({ where: { serialNumber: serial } }), 1, 'exactly one asset with that serial');
  assert.equal(await prisma.phoneDetail.count({ where: { assetId: after.id } }), 1, 'exactly one phone record');
  const phone = phoneOf(after);
  assert.equal(phone.imei, imei(2), 'the IMEI is never rewritten by an import');
  assert.equal(phone.color, 'White', 'the new colour landed');
  assert.equal(phone.model, 'Galaxy A13');
  assert.equal(phone.storage, '128 GB');
  assert.equal(phone.make, 'Samsung', 'the empty Make cell did not blank the stored make');
});

/* ───────────────────────────── 3. the same headers on a non-phone sheet are ignored ───────────────────────────── */

test('the same phone headers on a Monitors sheet are reported as ignored columns and write no phoneDetail', async () => {
  const a = await admin();
  const code = `P24C-MON-${RUN}`;
  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'Code', 'Color', 'Model', 'Make', 'Storage'],
    [[`${PREFIX} Monitor A`, `SN-P24C-MON-${RUN}`, code, 'Black', 'Galaxy A12', 'Samsung', '64 GB']],
  );

  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: monitors.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const { rows, columns } = preview.body.data;
  // A monitor has no colour, model, make or storage of its own: every one of those headers matched nothing, and
  // nothing similar exists in a Monitors sheet to point a suggestion at.
  assert.deepEqual(columns.unknown, [
    { header: 'Color', suggestion: null },
    { header: 'Model', suggestion: null },
    { header: 'Make', suggestion: null },
    { header: 'Storage', suggestion: null },
  ]);
  for (const header of ['Color', 'Model', 'Make', 'Storage']) assert.ok(!columns.matched.includes(header), `${header} is not a matched column`);
  assert.equal(rows[0].action, 'create', JSON.stringify(rows[0]));
  assert.equal(rows[0].values.phone, undefined, 'no phone values are read on a non-phone sheet');
  assert.equal(rows[0].values.color, undefined, 'and no asset column is invented for them either');

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: monitors.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1, JSON.stringify(applied.body.data));

  const asset = await readAsset(code);
  assert.equal(asset.categoryId, monitors.id);
  assert.equal(asset.phoneDetail, null, 'a monitor never gets a phone detail');
});

/* ───────────────────────────── 4. an empty cell in update mode never clears a stored value ───────────────────────────── */

test('an empty phone column in update mode leaves the stored value alone (empty means "not provided")', async () => {
  const a = await admin();
  const code = `P24C-EMPTY-${RUN}`;
  await prisma.asset.create({
    data: {
      code,
      categoryId: phones.id,
      name: `${PREFIX} Phone Empty`,
      condition: 'GOOD',
      phoneDetail: { create: { imei: imei(3), color: 'Graphite', model: 'A54', make: 'Samsung', storage: '128 GB' } },
    },
  });

  // Color / Model / Storage are in the sheet but empty; only Make carries a value.
  const sheet = await makeWorkbook(
    ['Code', 'Name*', 'Color', 'Model', 'Make', 'Storage'],
    [[code, `${PREFIX} Phone Empty v2`, '', '', 'Samsung Electronics', '']],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const row = preview.body.data.rows[0];
  assert.equal(row.action, 'update', JSON.stringify(row));
  assert.deepEqual(row.fields, ['name', 'phone.make'], 'only the filled phone cell is planned');
  assert.deepEqual(row.values.phone, { make: 'Samsung Electronics' });

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.updated, 1, JSON.stringify(applied.body.data));

  const phone = phoneOf(await readAsset(code));
  assert.equal(phone.make, 'Samsung Electronics', 'the filled cell changed');
  assert.equal(phone.color, 'Graphite', 'an empty cell did not clear the colour');
  assert.equal(phone.model, 'A54', 'nor the model');
  assert.equal(phone.storage, '128 GB', 'nor the storage');
  assert.equal(phone.imei, imei(3));
});

/* ───────────────────────────── 5. the Turkish and Arabic spellings ───────────────────────────── */

test('the Turkish (Renk / Marka / Hafıza) and Arabic (اللون / الطراز / الماركة / السعة) headers land on the phone record', async () => {
  const a = await admin();
  const code = `P24C-TR-${RUN}`;
  const tr = await makeWorkbook(
    ['Kod', 'Ad*', 'IMEI', 'Renk', 'Marka', 'Hafıza'],
    [[code, `${PREFIX} Telefon TR`, imei(4), 'Mavi', 'Xiaomi', '128 GB']],
  );
  const trPreview = await a.upload('/import/preview', tr, { type: 'assets', categoryId: phones.id });
  assert.equal(trPreview.status, 200, JSON.stringify(trPreview.body));
  assert.deepEqual(trPreview.body.data.columns.unknown, [], 'Renk / Marka / Hafıza are known headers');
  assert.equal(trPreview.body.data.rows[0].action, 'create', JSON.stringify(trPreview.body.data.rows[0]));
  const trApplied = await a.upload('/import/apply', tr, { type: 'assets', categoryId: phones.id });
  assert.equal(trApplied.status, 200, JSON.stringify(trApplied.body));
  assert.equal(trApplied.body.data.created, 1, JSON.stringify(trApplied.body.data));

  let phone = phoneOf(await readAsset(code));
  assert.deepEqual(
    { color: phone.color, make: phone.make, storage: phone.storage },
    { color: 'Mavi', make: 'Xiaomi', storage: '128 GB' },
  );

  // The Arabic sheet re-imports the same phone (matched by its code) — every phone column is replaced.
  const ar = await makeWorkbook(
    ['الرمز', 'الاسم*', 'اللون', 'الطراز', 'الماركة', 'السعة'],
    [[code, `${PREFIX} Telefon AR`, 'Siyah', 'Redmi Note 11', 'Xiaomi', '64 GB']],
  );
  const arPreview = await a.upload('/import/preview', ar, { type: 'assets', categoryId: phones.id });
  assert.equal(arPreview.status, 200, JSON.stringify(arPreview.body));
  assert.deepEqual(arPreview.body.data.columns.unknown, [], 'اللون / الطراز / الماركة / السعة are known headers');
  const arRow = arPreview.body.data.rows[0];
  assert.equal(arRow.action, 'update', JSON.stringify(arRow));
  assert.deepEqual(arRow.fields, ['name', 'phone.color', 'phone.model', 'phone.make', 'phone.storage']);
  const arApplied = await a.upload('/import/apply', ar, { type: 'assets', categoryId: phones.id });
  assert.equal(arApplied.status, 200, JSON.stringify(arApplied.body));
  assert.equal(arApplied.body.data.updated, 1, JSON.stringify(arApplied.body.data));

  phone = phoneOf(await readAsset(code));
  assert.deepEqual(
    { color: phone.color, model: phone.model, make: phone.make, storage: phone.storage },
    { color: 'Siyah', model: 'Redmi Note 11', make: 'Xiaomi', storage: '64 GB' },
  );
  assert.equal(phone.imei, imei(4), 'the IMEI stays exactly as the first import wrote it');
});

/* ───────────────────────────── 6. no IMEI → a warning, not a refusal ───────────────────────────── */

test('a phone column with no IMEI is a warning: the asset is still imported, the phone detail simply cannot exist yet', async () => {
  const a = await admin();
  const code = `P24C-NOIMEI-${RUN}`;
  const serial = `SN-P24C-NOIMEI-${RUN}`;
  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'Color', 'Model', 'Code'],
    [[`${PREFIX} Phone NoImei`, serial, 'Black', 'Galaxy A12', code]],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const row = preview.body.data.rows[0];
  assert.equal(row.action, 'create', 'the phone itself is still imported — an unknown IMEI must not lose the asset');
  assert.deepEqual(row.errors, [], 'a missing IMEI is not an invalid cell');
  assert.equal(row.warnings.length, 1, JSON.stringify(row));
  assert.equal(row.warnings[0].column, 'Color', 'the warning points at the phone column the sheet filled');
  // Phase 24 BE-24E: the sentence now carries a translatable identity; the English wording is unchanged (the text
  // lives in errorKeys.js only).
  assert.equal(row.warnings[0].key, 'importPhoneFieldsUnstored', 'the warning carries its registry key');
  assert.deepEqual(row.warnings[0].params, {}, 'nothing is interpolated into this sentence');
  assert.match(row.warnings[0].message, /needs an IMEI/);
  assert.deepEqual(row.values.phone, { color: 'Black', model: 'Galaxy A12' }, 'the values are still read and reported');

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1, JSON.stringify(applied.body.data));
  assert.deepEqual(applied.body.data.warnings, [{ row: 2, warnings: row.warnings }], 'the apply reports the same warning');
  assert.equal(
    applied.body.data.warnings[0].warnings[0].key,
    'importPhoneFieldsUnstored',
    'the apply carries the same key as the preview, so a client that skipped the preview can translate it',
  );

  const asset = await readAsset(code);
  assert.equal(asset.name, `${PREFIX} Phone NoImei`);
  assert.equal(asset.serialNumber, serial);
  assert.equal(asset.phoneDetail, null, 'no phone record can exist without an IMEI');

  // The same row WITH its IMEI: the next import matches the asset and creates the phone record on it.
  const fixed = await makeWorkbook(
    ['Name*', 'Serial number', 'IMEI', 'Color', 'Code'],
    [[`${PREFIX} Phone NoImei`, serial, imei(6), 'Black', code]],
  );
  const preview2 = await a.upload('/import/preview', fixed, { type: 'assets', categoryId: phones.id });
  assert.equal(preview2.status, 200, JSON.stringify(preview2.body));
  const row2 = preview2.body.data.rows[0];
  assert.equal(row2.action, 'update', JSON.stringify(row2));
  assert.equal(row2.warnings, undefined, 'with an IMEI there is nothing to warn about');
  assert.ok(row2.fields.includes('phone.color'), `the phone record is written: ${JSON.stringify(row2.fields)}`);

  const ok = await a.upload('/import/apply', fixed, { type: 'assets', categoryId: phones.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.updated, 1, JSON.stringify(ok.body.data));
  const phone = phoneOf(await readAsset(code));
  assert.equal(phone.imei, imei(6));
  assert.equal(phone.color, 'Black');
});

/* ───────────────────────────── 7. every category keeps its own meaning of "Model" ───────────────────────────── */

test('a "Model" column on a Printers sheet lands in the Printers custom field — never in a phone detail', async () => {
  const a = await admin();
  const code = `P24C-PRN-${RUN}`;
  const sheet = await makeWorkbook(
    ['Name*', 'Code', 'Model', 'Color'],
    [[`${PREFIX} Printer A`, code, 'M404dn', 'White']],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: printers.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const { rows, columns } = preview.body.data;
  assert.ok(columns.matched.includes('Model'), 'Model is a known header on a Printers sheet (its own custom column)');
  assert.deepEqual(columns.unknown, [{ header: 'Color', suggestion: null }], 'Color is not a printer column');
  assert.equal(rows[0].action, 'create', JSON.stringify(rows[0]));
  assert.equal(rows[0].values.phone, undefined);
  assert.deepEqual(rows[0].values.customFields, { model: 'M404dn' });

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: printers.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1, JSON.stringify(applied.body.data));

  const asset = await readAsset(code);
  assert.equal(asset.custom.model, 'M404dn', 'the printer\'s own Model column holds the value');
  assert.equal(asset.phoneDetail, null, 'a printer never gets a phone detail');
});

test('a Headphones sheet is not a phone sheet: its name contains "phone", its records carry no phoneDetail', async () => {
  const a = await admin();
  const code = `P24C-HDP-${RUN}`;
  const sheet = await makeWorkbook(
    ['Name*', 'Code', 'Model', 'Color', 'Storage'],
    [[`${PREFIX} Headphones A`, code, 'WH-1000XM4', 'Black', '64 GB']],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: headphones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const { rows, columns } = preview.body.data;
  assert.deepEqual(columns.unknown, [
    { header: 'Model', suggestion: null },
    { header: 'Color', suggestion: null },
    { header: 'Storage', suggestion: null },
  ], 'a headphone is not a phone — its phone-looking headers are ignored');
  for (const header of ['Model', 'Color', 'Storage']) assert.ok(!columns.matched.includes(header), `${header} is not a matched column`);
  assert.equal(rows[0].values.phone, undefined);

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: headphones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1, JSON.stringify(applied.body.data));
  assert.equal((await readAsset(code)).phoneDetail, null);
});
