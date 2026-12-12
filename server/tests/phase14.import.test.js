'use strict';
/**
 * Phase 14 — card BE-X (docs/PHASE_14_BACKUP_IMPORT.md §C): Excel templates + import for assets and employees.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and resets its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p14_import
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p14_import?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3117 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3117 node --test tests/phase14.import.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase14.import.test.js needs BASE_URL (your own server, e.g. http://localhost:3117)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase14.import.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to write import rows on handovers_dev — use a scratch database');

const prisma = require('../src/db');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/* ───────────────────────────── tiny API client ───────────────────────────── */

const PW = { admin: 'Admin#12345', 'tl.tr1': 'Leader#12345' };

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
  async req(method, path, { body } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    this.takeCookies(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  /** Multipart upload of an .xlsx buffer plus text fields; answers like req(). */
  async upload(path, buffer, fields = {}, filename = 'import.xlsx') {
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type: XLSX }), filename);
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method: 'POST',
      headers: { Cookie: this.cookieHeader() },
      body: fd,
    });
    this.takeCookies(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
}

const sessions = new Map();
function as(username) {
  if (!sessions.has(username)) {
    sessions.set(
      username,
      (async () => {
        const c = new Client();
        const r = await c.req('POST', '/auth/login', { body: { username, password: PW[username] } });
        assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
        return c;
      })(),
    );
  }
  return sessions.get(username);
}

/* ───────────────────────────── workbook helpers ───────────────────────────── */

const loadWb = async (buffer) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb;
};

/** Header texts of row 1 of a worksheet. */
function headersOf(ws) {
  const row = ws.getRow(1);
  const out = [];
  for (let i = 1; i <= row.cellCount; i += 1) out.push(row.getCell(i).text);
  return out;
}

/** Every non-empty cell of a worksheet, joined — for "does the readme say X" assertions. Merged slave cells are
 *  skipped: ExcelJS reports the merge master's value once per spanned cell. */
function sheetText(ws) {
  const parts = [];
  ws.eachRow((row) => row.eachCell((cell) => {
    if (cell.type === ExcelJS.ValueType.Merge) return;
    if (cell.text) parts.push(cell.text);
  }));
  return parts.join('\n');
}

/** A one-sheet Data workbook: headers + rows, no styling. */
async function makeWorkbook(headers, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.getRow(1).values = headers;
  rows.forEach((row, i) => {
    ws.getRow(i + 2).values = row;
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function getTemplate(client, query) {
  const res = await fetch(`${BASE}/api/v1/import/template?${new URLSearchParams(query)}`, {
    headers: { Cookie: client.cookieHeader() },
  });
  return {
    status: res.status,
    headers: res.headers,
    buffer: res.status === 200 ? Buffer.from(await res.arrayBuffer()) : null,
    body: res.status === 200 ? null : await res.json().catch(() => null),
  };
}

/* ───────────────────────────── fixtures ───────────────────────────── */

const PREFIX = 'P14 Import'; // every asset / employee this suite creates starts with this
const IMEI_BASE = String(Date.now()).slice(-10); // 10 digits
const imei = (i) => `999${IMEI_BASE}${String(i).padStart(2, '0')}`; // 15 digits, unique per run

let phones; // the seeded Phones category
let phoneFields; // its custom columns, in template order

async function category(name) {
  const a = await as('admin');
  const r = await a.req('GET', '/asset-categories?includeInactive=true');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const hit = r.body.flat.find((c) => c.name === name);
  assert.ok(hit, `seed category ${name}`);
  return hit;
}

async function cleanup() {
  await prisma.asset.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.employee.deleteMany({ where: { fullName: { startsWith: PREFIX } } });
  await prisma.auditLog.deleteMany({ where: { action: 'import.apply' } });
}

before(async () => {
  phones = await category('Phones');
  phoneFields = await prisma.assetCategoryField.findMany({
    where: { categoryId: phones.id },
    orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
  });
  assert.ok(phoneFields.length >= 5, 'the Phones category has custom columns in the seed');
  await cleanup();
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. assets template ───────────────────────────── */

test('GET /import/template?type=assets (Phones) — Data / readme / lists, base + custom headers, grey example row', async () => {
  const a = await as('admin');
  const res = await getTemplate(a, { type: 'assets', categoryId: phones.id, lang: 'en' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.headers.get('content-type'), /spreadsheetml\.sheet/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="handovers-assets-PHN-template\.xlsx"/);

  const wb = await loadWb(res.buffer);
  const data = wb.getWorksheet('Data');
  const readme = wb.getWorksheet('readme');
  const lists = wb.getWorksheet('lists');
  assert.ok(data, 'Data sheet');
  assert.ok(readme, 'readme sheet');
  assert.ok(lists, 'lists sheet');

  // Base columns in the spec order, then one column per custom field, labelled with the field's own label.
  assert.deepEqual(headersOf(data), [
    'Name*',
    'Serial number',
    'IMEI',
    'Condition',
    'Quantity',
    'Room',
    'Notes',
    ...phoneFields.map((f) => `${f.label}${f.required ? '*' : ''}`),
  ]);

  // The example row is there and greyed (italic + grey fill), so it cannot be mistaken for a data row.
  const example = data.getRow(2);
  assert.equal(example.getCell(1).text, 'Samsung Galaxy A12');
  assert.equal(example.getCell(4).text, 'GOOD');
  assert.equal(example.getCell(1).fill.fgColor.argb, 'FFF2F2F2');
  assert.equal(example.getCell(1).font.italic, true);
  assert.equal(data.getRow(1).getCell(1).font.bold, true);

  // readme: the category, every column, required-vs-optional and the upsert sentence (Phase 24 §2 — an import
  // now refreshes a matched asset instead of never updating).
  const text = sheetText(readme);
  assert.match(text, /Category: Phones \(code prefix PHN\)/);
  assert.match(text, /CREATED or UPDATED/);
  assert.match(text, /Required columns are marked with \*/);
  for (const label of headersOf(data)) assert.ok(text.includes(label), `readme explains "${label}"`);
  // The optional Code column is not printed, but the readme still explains it (the parser accepts it).
  assert.ok(!headersOf(data).includes('Code'), 'Code is not printed in the template');
  assert.match(text, /Optional column, not printed in this template/);

  // lists: the allowed Condition values.
  const listText = sheetText(lists);
  for (const c of ['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED']) assert.ok(listText.includes(c), `lists holds ${c}`);
});

test('GET /import/template?type=assets without categoryId — base columns only, readme says the custom columns depend on the category', async () => {
  const a = await as('admin');
  const res = await getTemplate(a, { type: 'assets', lang: 'en' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.headers.get('content-disposition'), /handovers-assets-template\.xlsx/);

  const data = (await loadWb(res.buffer)).getWorksheet('Data');
  assert.deepEqual(headersOf(data), ['Name*', 'Serial number', 'IMEI', 'Condition', 'Quantity', 'Room', 'Notes']);

  const text = sheetText((await loadWb(res.buffer)).getWorksheet('readme'));
  assert.match(text, /WITHOUT a category/);
  assert.match(text, /custom columns depend on the category/);
});

test('the generated assets template previews its own example row as create, with the custom values mapped', async () => {
  const a = await as('admin');
  const res = await getTemplate(a, { type: 'assets', categoryId: phones.id, lang: 'en' });
  const preview = await a.upload('/import/preview', res.buffer, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));

  const { rows, columns, summary, category: cat } = preview.body.data;
  assert.deepEqual(columns.unknown, [], 'the template ships no unknown header');
  assert.deepEqual(cat, { id: phones.id, name: 'Phones', codePrefix: 'PHN' });
  assert.equal(summary.rows, 1, 'the example row is the only data row');
  assert.equal(rows[0].action, 'create', JSON.stringify(rows[0]));
  assert.equal(rows[0].values.name, 'Samsung Galaxy A12');
  assert.equal(rows[0].values.room, 'TR1');
  // Every custom column of the category is filled from the example row, keyed by the field's key.
  assert.deepEqual(Object.keys(rows[0].values.customFields).sort(), phoneFields.map((f) => f.key).sort());
});

test('the Arabic template matches its headers and is read back with no unknown column', async () => {
  const a = await as('admin');
  const res = await getTemplate(a, { type: 'assets', categoryId: phones.id, lang: 'ar' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const headers = headersOf((await loadWb(res.buffer)).getWorksheet('Data'));
  assert.equal(headers[0], 'الاسم*');
  const preview = await a.upload('/import/preview', res.buffer, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.data.columns.unknown, [], 'الاسم*/الغرفة/… are recognised headers');
  assert.equal(preview.body.data.rows[0].action, 'create', JSON.stringify(preview.body.data.rows[0]));
  assert.equal(preview.body.data.rows[0].values.name, 'Samsung Galaxy A12');
  assert.equal(preview.body.data.rows[0].values.room, 'TR1');
  // An Arabic error names the Arabic header it belongs to.
  const bad = await makeWorkbook(['الاسم*', 'الحالة الفنية'], [['هاتف اختبار', 'BROKEN']]);
  const badPreview = await a.upload('/import/preview', bad, { type: 'assets', categoryId: phones.id });
  assert.equal(badPreview.body.data.rows[0].errors[0].column, 'الحالة الفنية');
});

/* ───────────────────────────── 2. preview + validation ───────────────────────────── */

/** The filled assets sheet the preview / apply tests share: 2 good rows, 3 bad ones, shuffled column order. */
function assetsSheet() {
  return makeWorkbook(
    ['Notes', 'Room', 'IMEI', 'Condition', 'Quantity', 'Serial number', 'Name*', 'Purchase date', 'Warranty', 'Screen protector fitted', 'Extra column'],
    [
      // row 2 — good, every column filled, custom fields included
      ['first import', 'TR1', imei(1), 'NEW', 2, 'SN-P14-1', `${PREFIX} Phone A`, '2025-03-01', '1 year', 'yes', 'junk'],
      // row 3 — good, only the required column (defaults apply)
      ['', '', imei(2), '', '', '', `${PREFIX} Phone B`, '', '', '', ''],
      // row 4 — bad condition value
      ['', '', imei(3), 'BROKEN', 1, '', `${PREFIX} Phone C`, '', '', '', ''],
      // row 5 — unknown room code
      ['', 'ZZ9', imei(4), 'GOOD', 1, '', `${PREFIX} Phone D`, '', '', '', ''],
      // row 6 — an IMEI that is not 14–17 digits (Phase 24 §2: a well-formed IMEI that already exists is an
      // update now, not an error, so the "one error per problem" row uses a broken one instead)
      ['', '', 'IMEI-ABC', 'GOOD', 1, '', `${PREFIX} Phone E`, '', '', '', ''],
    ],
  );
}

test('POST /import/preview — columns matched by header text (any order), custom values mapped, one row error per problem', async () => {
  const a = await as('admin');
  const r = await a.upload('/import/preview', await assetsSheet(), { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { rows, columns, summary } = r.body.data;

  // Phase 24 §2: the summary now counts every row class (this sheet has nothing to update or skip).
  assert.deepEqual(summary, { rows: 5, willCreate: 2, willUpdate: 0, willRestore: 0, errors: 3, skipped: 0 });
  // Phase 24 §1: an unknown header carries its "did you mean" — null here, "Extra column" is not close to anything.
  assert.deepEqual(
    columns.unknown,
    [{ header: 'Extra column', suggestion: null }],
    'unknown headers are reported',
  );
  assert.deepEqual(rows.map((x) => x.row), [2, 3, 4, 5, 6]);
  assert.deepEqual(rows.map((x) => x.action), ['create', 'create', 'error', 'error', 'error']);

  // Custom values mapped through the field definitions (date / select / boolean).
  assert.deepEqual(rows[0].values.customFields, {
    purchase_date: '2025-03-01',
    warranty: '1 year',
    screen_protector: true,
  });
  assert.equal(rows[0].values.condition, 'NEW');
  assert.equal(rows[0].values.quantity, 2);
  assert.equal(rows[0].values.roomId, (await prisma.room.findUnique({ where: { code: 'TR1' } })).id);

  // Defaults: condition GOOD, quantity 1, no room.
  assert.equal(rows[1].values.condition, 'GOOD');
  assert.equal(rows[1].values.quantity, 1);
  assert.equal(rows[1].values.roomId, null);

  // Each problem is a row error on the column it belongs to.
  const errOn = (row, column) => rows.find((x) => x.row === row).errors.filter((e) => e.column === column);
  assert.equal(errOn(4, 'Condition').length, 1, JSON.stringify(rows[2]));
  assert.match(errOn(4, 'Condition')[0].message, /Condition must be one of/);
  assert.equal(errOn(5, 'Room').length, 1, JSON.stringify(rows[3]));
  assert.match(errOn(5, 'Room')[0].message, /Unknown room code "ZZ9"/);
  assert.equal(errOn(6, 'IMEI').length, 1, JSON.stringify(rows[4]));
  assert.match(errOn(6, 'IMEI')[0].message, /IMEI must be 14-17 digits/);
  // A bad row does not take the good ones with it.
  assert.deepEqual(rows[2].values.customFields, {});
});

test('POST /import/preview — a duplicate IMEI inside the file is skipped, not applied twice', async () => {
  const a = await as('admin');
  const sheet = await makeWorkbook(
    ['Name*', 'IMEI'],
    [
      [`${PREFIX} Dup A`, imei(7)],
      [`${PREFIX} Dup B`, imei(7)],
    ],
  );
  const r = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { rows, summary } = r.body.data;
  // Phase 24 §2: a duplicate inside the file is the 'skipped' class — the first row owns the IMEI.
  assert.deepEqual(rows.map((x) => x.action), ['create', 'skipped']);
  assert.match(rows[1].reason, /IMEI .* appears twice in this file \(row 2\)/);
  assert.deepEqual(rows[1].errors, []);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.willCreate, 1);
});

test('POST /import/preview — request-level refusals: assets need a category, the workbook needs Name*, the file must be .xlsx', async () => {
  const a = await as('admin');

  const noCat = await a.upload('/import/preview', await assetsSheet(), { type: 'assets' });
  assert.equal(noCat.status, 400, JSON.stringify(noCat.body));
  assert.equal(noCat.body.error.code, 'BAD_REQUEST');
  assert.match(noCat.body.error.message, /categoryId is required/);

  const noName = await a.upload('/import/preview', await makeWorkbook(['Serial number', 'Room'], [['SN-1', 'TR1']]), {
    type: 'assets',
    categoryId: phones.id,
  });
  assert.equal(noName.status, 400, JSON.stringify(noName.body));
  assert.match(noName.body.error.message, /Missing required column\(s\): Name\*/);

  const notXlsx = await a.req('POST', '/import/preview');
  assert.equal(notXlsx.status, 400);

  const textFile = new FormData();
  textFile.append('file', new Blob([Buffer.from('not a workbook')], { type: XLSX }), 'bad.xlsx');
  textFile.append('type', 'assets');
  textFile.append('categoryId', phones.id);
  const bad = await fetch(`${BASE}/api/v1/import/preview`, { method: 'POST', headers: { Cookie: a.cookieHeader() }, body: textFile });
  assert.equal(bad.status, 400, await bad.text());
});

test('a required custom column missing from the sheet is refused by name', async () => {
  const a = await as('admin');
  const sims = await category('SIM Cards');
  const tpl = await getTemplate(a, { type: 'assets', categoryId: sims.id, lang: 'en' });
  assert.ok(headersOf((await loadWb(tpl.buffer)).getWorksheet('Data')).includes('Phone number*'), 'the required SIM column is printed with *');

  const noPhoneNumber = await a.upload('/import/preview', await makeWorkbook(['Name*'], [['SIM test']]), {
    type: 'assets',
    categoryId: sims.id,
  });
  assert.equal(noPhoneNumber.status, 400, JSON.stringify(noPhoneNumber.body));
  assert.match(noPhoneNumber.body.error.message, /Missing required column\(s\): Phone number\*/);
});

/* ───────────────────────────── 3. apply ───────────────────────────── */

test('POST /import/apply — creates exactly the valid rows, reports the invalid ones, writes one audit row', async () => {
  const a = await as('admin');
  const sheet = await assetsSheet();
  const r = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.created, 2);
  assert.equal(r.body.data.updated, 0);
  assert.equal(r.body.data.restored, 0);
  // Phase 24 §2: `errors` are invalid rows, `skipped` is the file-duplicate class — this sheet has none of those.
  assert.deepEqual(r.body.data.skipped, []);
  assert.deepEqual(r.body.data.errors.map((e) => e.row), [4, 5, 6]);
  assert.equal(r.body.data.errors[0].errors[0].column, 'Condition');

  const made = await prisma.asset.findMany({
    where: { name: { startsWith: PREFIX } },
    include: { customValues: { include: { field: true } }, phoneDetail: true, category: true },
    orderBy: { name: 'asc' },
  });
  assert.equal(made.length, 2, 'exactly the two valid rows were created');
  assert.deepEqual(made.map((x) => x.name), [`${PREFIX} Phone A`, `${PREFIX} Phone B`]);
  for (const asset of made) {
    assert.match(asset.code, /^PHN-\d{6}$/, 'codes come from the category prefix');
    assert.equal(asset.categoryId, phones.id);
    assert.equal(asset.status, 'AVAILABLE');
  }
  const [phoneA, phoneB] = made;
  assert.equal(phoneA.phoneDetail.imei, imei(1));
  assert.equal(phoneB.phoneDetail.imei, imei(2));
  assert.equal(phoneA.serialNumber, 'SN-P14-1');
  assert.equal(phoneA.qty, 2);
  assert.equal(phoneA.notes, 'first import');
  assert.equal(phoneB.qty, 1);
  const custom = Object.fromEntries(phoneA.customValues.map((v) => [v.field.key, v.value]));
  assert.deepEqual(custom, { purchase_date: '2025-03-01', warranty: '1 year', screen_protector: true });

  const log = await prisma.auditLog.findFirst({ where: { action: 'import.apply' }, orderBy: { createdAt: 'desc' } });
  assert.ok(log, 'an audit row is written');
  assert.equal(log.meta.type, 'assets');
  assert.equal(log.meta.created, 2);
  assert.equal(log.meta.updated, 0);
  assert.equal(log.meta.skipped, 0);
  assert.equal(log.meta.errors, 3);

  // Running the same sheet again creates nothing and duplicates nothing: Phase 24 §2 matches the rows on their
  // IMEI and refreshes those two assets instead of refusing them (or creating copies).
  const again = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.data.created, 0, JSON.stringify(again.body.data));
  assert.equal(again.body.data.updated, 2);
  assert.deepEqual(again.body.data.skipped, []);
  assert.deepEqual(again.body.data.errors.map((e) => e.row), [4, 5, 6]);
  assert.equal(await prisma.asset.count({ where: { name: { startsWith: PREFIX } } }), 2, 'still two, nothing duplicated');
});

test('POST /import/apply — the optional Code column is honoured, and a duplicate code inside the file is skipped', async () => {
  const a = await as('admin');
  // Two rows with the same user-supplied code: the preview reports the repeat as skipped, so only the first row
  // is applied — nothing is renamed or merged behind the owner's back.
  const sheet = await makeWorkbook(
    ['Name*', 'Code'],
    [
      [`${PREFIX} Code A`, 'P14-DUP-1'],
      [`${PREFIX} Code B`, 'P14-DUP-1'],
    ],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.data.rows.map((x) => x.action), ['create', 'skipped']);
  assert.match(preview.body.data.rows[1].reason, /Code "P14-DUP-1" appears twice in this file \(row 2\)/);

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.body.data.created, 1);
  assert.equal(applied.body.data.updated, 0);
  assert.deepEqual(applied.body.data.skipped.map((s) => s.row), [3]);
  const asset = await prisma.asset.findUnique({ where: { code: 'P14-DUP-1' } });
  assert.equal(asset.name, `${PREFIX} Code A`, 'the explicit code is used as given');
});

/* ───────────────────────────── 4. employees ───────────────────────────── */

test('GET /import/template?type=employees&lang=tr — Turkish headers, and the filled template round-trips through preview + apply', async () => {
  const a = await as('admin');
  const res = await getTemplate(a, { type: 'employees', lang: 'tr' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.headers.get('content-disposition'), /handovers-employees-template\.xlsx/);

  const wb = await loadWb(res.buffer);
  const data = wb.getWorksheet('Data');
  assert.deepEqual(headersOf(data), ['Ad soyad*', 'Departman*', 'Oda', 'Telefon', 'Kurum içi e-posta', 'Durum', 'Notlar']);
  const readme = sheetText(wb.getWorksheet('readme'));
  assert.match(readme, /Excel içe aktarma — personel/);
  assert.match(readme, /GÜNCELLENİR/); // Phase 24 §2: the readme no longer promises "never updated"
  assert.ok(sheetText(wb.getWorksheet('lists')).includes('ON_LEAVE'));

  // Type over the grey example row, add a second row whose status is the INACTIVE alias.
  const run = String(Date.now()).slice(-4);
  data.getRow(2).values = [`${PREFIX} Sofia ${run}`, 'Call Center', 'TR1', '+90 555 111 22 33', `p14.${run}@clinic.local`, 'ACTIVE', 'from template'];
  data.getRow(3).values = [`${PREFIX} Elif ${run}`, 'Call Center', '', '', '', 'INACTIVE', ''];
  const filled = Buffer.from(await wb.xlsx.writeBuffer());

  const preview = await a.upload('/import/preview', filled, { type: 'employees' });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(
    preview.body.data.summary,
    { rows: 2, willCreate: 2, willUpdate: 0, willRestore: 0, errors: 0, skipped: 0 },
    JSON.stringify(preview.body.data.rows),
  );
  assert.equal(preview.body.data.rows[1].values.status, 'LEFT', 'INACTIVE is accepted as LEFT');

  const applied = await a.upload('/import/apply', filled, { type: 'employees' });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(applied.body.data, { created: 2, updated: 0, restored: 0, errors: [], skipped: [] });

  const dept = await prisma.departmentTeam.findFirst({ where: { name: 'Call Center' } });
  const room = await prisma.room.findUnique({ where: { code: 'TR1' } });
  const sofia = await prisma.employee.findFirst({ where: { fullName: `${PREFIX} Sofia ${run}` } });
  assert.ok(sofia, 'the employee exists');
  assert.equal(sofia.departmentTeamId, dept.id);
  assert.equal(sofia.roomId, room.id);
  assert.equal(sofia.phoneContact, '+90 555 111 22 33');
  assert.equal(sofia.internalEmail, `p14.${run}@clinic.local`);
  assert.equal(sofia.notes, 'from template');
  const elif = await prisma.employee.findFirst({ where: { fullName: `${PREFIX} Elif ${run}` } });
  assert.equal(elif.status, 'LEFT');
  assert.equal(elif.roomId, null);
});

test('POST /import/preview?type=employees — unknown department, duplicate name+room and an existing employee: errors and a skip', async () => {
  const a = await as('admin');
  const sheet = await makeWorkbook(
    ['Full name*', 'Department*', 'Room', 'Status'],
    [
      [`${PREFIX} New Person`, 'Call Center', 'TR1', 'ACTIVE'],
      [`${PREFIX} New Person`, 'Call Center', 'TR1', 'ACTIVE'], // same name + room twice
      [`${PREFIX} Nobody`, 'No Such Department', '', 'ACTIVE'],
      ['Sofia Petrova', 'Call Center', 'TR1', 'ACTIVE'], // seeded employee: same name + department
    ],
  );
  const r = await a.upload('/import/preview', sheet, { type: 'employees' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { rows, summary } = r.body.data;
  // Phase 24 §2: the repeated person is the 'skipped' class; the unknown department and the existing employee
  // stay errors (employees are never updated by an import).
  assert.deepEqual(summary, { rows: 4, willCreate: 1, willUpdate: 0, willRestore: 0, errors: 2, skipped: 1 });
  assert.deepEqual(rows.map((x) => x.action), ['create', 'skipped', 'error', 'error']);
  assert.match(rows[1].reason, /already appears on row 2/);
  assert.equal(rows[2].errors[0].column, 'Department*');
  assert.match(rows[2].errors[0].message, /Unknown department "No Such Department"/);
  assert.equal(rows[3].errors[0].column, 'Full name*');
  assert.match(rows[3].errors[0].message, /already exists in Call Center/);
});

/* ───────────────────────────── 5. ADMIN only ───────────────────────────── */

test('every import endpoint is ADMIN only — a team leader gets 403', async () => {
  const tl = await as('tl.tr1');
  const before = await prisma.asset.count({ where: { name: { startsWith: PREFIX } } });
  const tpl = await getTemplate(tl, { type: 'assets' });
  assert.equal(tpl.status, 403);
  assert.equal(tpl.body.error.code, 'FORBIDDEN');

  const preview = await tl.upload('/import/preview', await assetsSheet(), { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 403, JSON.stringify(preview.body));

  const apply = await tl.upload('/import/apply', await assetsSheet(), { type: 'assets', categoryId: phones.id });
  assert.equal(apply.status, 403, JSON.stringify(apply.body));
  assert.equal(apply.body.error.code, 'FORBIDDEN');

  // Nothing was written by the refused calls.
  assert.equal(await prisma.asset.count({ where: { name: { startsWith: PREFIX } } }), before);
});
