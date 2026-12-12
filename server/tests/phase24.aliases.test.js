'use strict';
/**
 * Phase 24 — card BE-24A (docs/PHASE_24_IMPORT_COLUMNS.md §1): header aliases + "did you mean".
 *
 * The owner's own workbook has a column headed "Note"; the importer only knew "Notes", so the column was silently
 * ignored and the asset was created without a note. This suite proves the alias list now lands it, that a header
 * which matches nothing is reported with a suggestion (or with none, when it is genuinely unrelated), and that the
 * pre-existing refusals — duplicate column, missing required column — behave exactly as before.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and resets its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p24_aliases
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p24_aliases?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3071 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3071 node --test tests/phase24.aliases.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase24.aliases.test.js needs BASE_URL (your own server, e.g. http://localhost:3071)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase24.aliases.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to write import rows on handovers_dev — use a scratch database');

const prisma = require('../src/db');
const svc = require('../src/services/import.service');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/* ───────────────────────────── tiny API client (the same shape the other import suite uses) ───────────────────────────── */

const PW = { admin: 'Admin#12345' };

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
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method: 'POST',
      headers: { Cookie: this.cookieHeader() },
      body: fd,
    });
    return { status: res.status, body: await this.json(res), headers: res.headers };
  }
}

let adminPromise = null;
function admin() {
  if (!adminPromise) {
    adminPromise = (async () => {
      const c = new Client();
      const r = await c.req('POST', '/auth/login', { body: { username: 'admin', password: PW.admin } });
      assert.equal(r.status, 200, `login admin: ${JSON.stringify(r.body)}`);
      return c;
    })();
  }
  return adminPromise;
}

/* ───────────────────────────── workbook helper ───────────────────────────── */

/** A one-sheet Data workbook: headers + rows, no styling — the shape a hand-made sheet has. */
async function makeWorkbook(headers, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.getRow(1).values = headers;
  rows.forEach((row, i) => {
    ws.getRow(i + 2).values = row;
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* ───────────────────────────── fixtures ───────────────────────────── */

const PREFIX = 'P24 Alias'; // every asset / employee this suite creates starts with this
const RUN = String(Date.now()).slice(-6);

let phones; // the seeded Phones category

async function cleanup() {
  await prisma.asset.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.asset.deleteMany({ where: { code: { startsWith: 'P24-' } } });
  await prisma.employee.deleteMany({ where: { fullName: { startsWith: PREFIX } } });
}

before(async () => {
  const a = await admin();
  const r = await a.req('GET', '/asset-categories?includeInactive=true');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  phones = r.body.flat.find((c) => c.name === 'Phones');
  assert.ok(phones, 'seed category Phones');
  await cleanup();
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. the owner's own workbook ───────────────────────────── */

test('a column headed "Note" lands in notes — preview matches it and the created asset carries the note', async () => {
  const a = await admin();
  const note = 'kırık ekran / cracked screen — TR1 rafı';
  // The owner's header row, in his own words: Note (not Notes) and a Rate column that is not ours at all.
  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'Condition', 'Note', 'Rate'],
    [[`${PREFIX} Note Phone`, 'SN-P24-NOTE', 'NEW', note, '75']],
  );

  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const { rows, columns, summary } = preview.body.data;

  assert.ok(columns.matched.includes('Note'), `the Note column matched: ${JSON.stringify(columns)}`);
  assert.deepEqual(columns.unknown, [{ header: 'Rate', suggestion: null }], 'Rate is reported, with no suggestion');
  assert.equal(summary.rows, 1);
  assert.equal(rows[0].action, 'create', JSON.stringify(rows[0]));
  assert.equal(rows[0].values.notes, note, 'the Note column is read as notes');
  assert.equal(rows[0].values.serialNumber, 'SN-P24-NOTE');
  assert.equal(rows[0].values.condition, 'NEW');

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1);

  const asset = await prisma.asset.findFirst({ where: { name: `${PREFIX} Note Phone` } });
  assert.ok(asset, 'the asset exists');
  assert.equal(asset.notes, note, 'the note came out populated — the root cause of the card');
  assert.equal(asset.serialNumber, 'SN-P24-NOTE');
});

/* ───────────────────────────── 2. the notes column answers to every spelling ───────────────────────────── */

test('notes is matched whatever the case, spacing or plural form: NOTES, "notes ", Not, Notlar, Remark, Comments, ملاحظة', async () => {
  const a = await admin();
  const headers = ['NOTES', 'notes ', 'Note', 'Not', 'Notlar', 'Remark', 'Comments', 'ملاحظة'];
  for (const [i, header] of headers.entries()) {
    const name = `${PREFIX} Spelling ${i}`;
    const sheet = await makeWorkbook(['Name*', header], [[name, `note via ${header.trim()}`]]);
    const r = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
    assert.equal(r.status, 200, `${header}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body.data.columns.unknown, [], `${header} is a known header`);
    assert.equal(r.body.data.rows[0].values.notes, `note via ${header.trim()}`, `${header} fills notes`);
    assert.equal(r.body.data.rows[0].action, 'create', `${header}: ${JSON.stringify(r.body.data.rows[0])}`);
  }
});

/* ───────────────────────────── 3. genuinely unrelated columns ───────────────────────────── */

test('a genuinely unrelated column is reported with no suggestion: Rate, Price', async () => {
  const a = await admin();
  const sheet = await makeWorkbook(
    ['Name*', 'Rate', 'Price'],
    [[`${PREFIX} Unrelated`, '75', '1200']],
  );
  const r = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.columns.unknown, [
    { header: 'Rate', suggestion: null },
    { header: 'Price', suggestion: null },
  ]);
  // Nothing is dropped from the row because of them: the row is still a create.
  assert.equal(r.body.data.rows[0].action, 'create', JSON.stringify(r.body.data.rows[0]));
  assert.equal(r.body.data.rows[0].values.notes, null);
});

/* ───────────────────────────── 4. did you mean ───────────────────────────── */

test('a near-miss header gets a "did you mean", distinguishable from an unrelated one in the same preview', async () => {
  const a = await admin();
  // A typo of the notes column next to a column that is not ours: one suggestion, one null.
  const sheet = await makeWorkbook(
    ['Name*', 'Nots', 'Price'],
    [[`${PREFIX} Did You Mean`, 'kırık', '1200']],
  );
  const r = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.columns.unknown, [
    { header: 'Nots', suggestion: 'Notes' },
    { header: 'Price', suggestion: null },
  ]);
  // The suggestion is advice, not a silent mapping: the typo'd column still carries nothing into the row.
  assert.equal(r.body.data.rows[0].values.notes, null, 'Nots is NOT read as Notes');
});

test('suggestHeader — the card\'s own example, and the two unrelated columns, at the list level', () => {
  const assetCols = svc.columnsFor({ type: 'assets', fields: [] });
  const empCols = svc.columnsFor({ type: 'employees', fields: [] });

  // The header that started it all: as an unmatched header it produces the suggestion "Notes".
  assert.equal(svc.suggestHeader('Note', assetCols), 'Notes');
  assert.equal(svc.suggestHeader('Note', empCols), 'Notes', 'the same did-you-mean on the employees sheet');

  for (const cols of [assetCols, empCols]) {
    for (const header of ['Rate', 'Price', 'Extra column', 'Whatever']) {
      assert.equal(svc.suggestHeader(header, cols), null, `"${header}" is unrelated — no suggestion`);
    }
  }
  // A plural/singular pair and a typo both resolve to the column's own label.
  assert.equal(svc.suggestHeader('Codes', assetCols), 'Code');
  assert.equal(svc.suggestHeader('Seri Noo', assetCols), 'Serial number');
  assert.equal(svc.suggestHeader('Departmant', empCols), 'Department');
});

/* ───────────────────────────── 5. the other languages and the other sheet ───────────────────────────── */

test('a Turkish sheet — Ad, Seri No, Oda, Adet, Durum, Notlar, Kod — imports every column', async () => {
  const a = await admin();
  const name = `${PREFIX} TR Sheet ${RUN}`;
  const code = `P24-TR-${RUN}`;
  const sheet = await makeWorkbook(
    ['Ad', 'Seri No', 'Oda', 'Adet', 'Durum', 'Notlar', 'Kod'],
    [[name, 'SN-P24-TR', 'TR1', 2, 'NEW', 'Türkçe başlıklarla', code]],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.data.columns.unknown, [], 'every Turkish header is known');
  const values = preview.body.data.rows[0].values;
  assert.equal(values.name, name);
  assert.equal(values.serialNumber, 'SN-P24-TR');
  assert.equal(values.room, 'TR1');
  assert.equal(values.quantity, 2);
  assert.equal(values.condition, 'NEW');
  assert.equal(values.notes, 'Türkçe başlıklarla');
  assert.equal(values.code, code);

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(applied.body.data.created, 1, JSON.stringify(applied.body));
  const asset = await prisma.asset.findFirst({ where: { code } });
  assert.ok(asset, 'the asset was created with the sheet\'s own code');
  assert.equal(asset.notes, 'Türkçe başlıklarla');
  assert.equal(asset.qty, 2);
});

test('an employee sheet accepts "Employee name", "Employee" and a plain "Name", and "Note" again', async () => {
  const a = await admin();
  const headers = ['Employee name', 'Employee', 'Name'];
  for (const [i, header] of headers.entries()) {
    const fullName = `${PREFIX} Employee ${i} ${RUN}`;
    const sheet = await makeWorkbook([`${header}*`, 'Department*', 'Note'], [[fullName, 'Call Center', 'personel notu']]);
    const r = await a.upload('/import/preview', sheet, { type: 'employees' });
    assert.equal(r.status, 200, `${header}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body.data.columns.unknown, [], `${header} is a known employee header`);
    assert.equal(r.body.data.rows[0].values.fullName, fullName, `${header} fills fullName`);
    assert.equal(r.body.data.rows[0].values.notes, 'personel notu', `${header} sheet: Note fills notes`);
  }
});

/* ───────────────────────────── 6. the refusals are unchanged ───────────────────────────── */

test('a duplicate header still raises importDuplicateColumn — "Notes" and "Note" are the same column now', async () => {
  const a = await admin();
  const sheet = await makeWorkbook(['Name*', 'Notes', 'Note'], [[`${PREFIX} Dup Column`, 'a', 'b']]);
  const r = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.key, 'importDuplicateColumn');
  assert.match(r.body.error.message, /Column "Note" appears more than once in the header row/);
});

test('a missing required column still reports as before — and it is not fooled by a near-miss', async () => {
  const a = await admin();
  const sheet = await makeWorkbook(['Nam', 'Notes'], [[`${PREFIX} Missing Name`, 'a']]);
  const r = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.key, 'importMissingColumns');
  assert.match(r.body.error.message, /Missing required column\(s\): Name\*/);
});
