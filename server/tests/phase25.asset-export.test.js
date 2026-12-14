'use strict';
/**
 * Phase 25 — card BE-25A: GET /api/v1/assets/export?format=csv|xlsx — the whole filtered asset list as a file.
 *
 * The owner has to hand his real asset list to the reviewer (the assignment proposal is built against HIS codes,
 * e.g. PHN-000122), and until this card the app could not produce one: GET /reports/who-has-what lists ACTIVE
 * assignments only, and he has none. This suite proves, over the real API:
 *
 *   - a CSV export is UTF-8 with BOM, comma separated, every field quoted, with the header line and exactly N+1
 *     lines for N assets; the Code cell is wrapped in unicode-bidi isolates (LRI … PDI) so Arabic Excel still
 *     reads it as an LTR code;
 *   - the SAME filters as GET /assets are honoured — the exported set is compared row-for-row with the list
 *     endpoint's answer for the same query (category, status, hideDisposed, sort), proving the where-builder is
 *     shared, not forked;
 *   - non-ASCII (Turkish, Arabic) survives the round trip;
 *   - a TEAM_LEADER gets 403 (reports:export), a MANAGER gets the file;
 *   - an XLSX export opens with one sheet named `Assets`, the twelve headers in contract order, a styled header
 *     row (like the import template) and a real date in Created;
 *   - a filter matching more than 5000 assets is refused with a 400 carrying the keyed message that names the
 *     limit and tells the caller to narrow the filter — never a truncated file;
 *   - every successful export leaves an `asset.export` audit row with the filter summary and the row count.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and resets its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   node /path/to/mkdb.cjs p25a
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p25a?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3131 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3131 node --test tests/phase25.asset-export.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase25.asset-export.test.js needs BASE_URL (your own server, e.g. http://localhost:3131)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase25.asset-export.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to run against handovers_dev — use a scratch database');

const prisma = require('../src/db');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** The contract column order, in one place: every assertion below reads from it. */
const HEADERS = [
  'Code',
  'Category',
  'Name',
  'Serial number',
  'IMEI',
  'Condition',
  'Status',
  'Room',
  'Holder',
  'Quantity',
  'Notes',
  'Created',
];

/** LRI (U+2066) … PDI (U+2069) — the invisible isolates the Code cell carries. */
const LRI = '\u2066';
const PDI = '\u2069';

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
  /** GET a file endpoint: status, headers, raw bytes, and the body as UTF-8 text for the CSV cases. */
  async file(path) {
    const res = await fetch(`${BASE}/api/v1${path}`, { headers: { Cookie: this.cookieHeader() } });
    this.takeCookies(res);
    const buffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, buffer, text: buffer.toString('utf8') };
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

/* ───────────────────────────── fixtures ───────────────────────────── */

const RUN = String(Date.now()).slice(-6);
const NAME = `P25A ${RUN}`;
/** Category codePrefixes this suite owns (2-5 LETTERS, so a run number cannot go in them). */
const PREFIX = ['QTA', 'QTB', 'QTC'];

let catA; // the fixture category: 2 available assets + 1 disposed
let catB; // the other category: one asset that must never appear in an A export
let bulk; // the >5000 category
let roomTR1;
let roomTR4;
let adminUser;
const made = { a1: null, a2: null, a3: null, b1: null };

async function cleanup() {
  const cats = await prisma.assetCategory.findMany({ where: { codePrefix: { in: PREFIX } }, select: { id: true } });
  const ids = cats.map((c) => c.id);
  if (ids.length) {
    await prisma.asset.deleteMany({ where: { categoryId: { in: ids } } });
    await prisma.assetCategory.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.auditLog.deleteMany({ where: { action: 'asset.export' } });
}

async function post(path, body) {
  const a = await as('admin');
  const r = await a.req('POST', path, { body });
  assert.equal(r.status, 201, `POST ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
}

before(async () => {
  const a = await as('admin');
  adminUser = await prisma.user.findFirst({ where: { username: 'admin' } });
  roomTR1 = await prisma.room.findUnique({ where: { code: 'TR1' } });
  roomTR4 = await prisma.room.findUnique({ where: { code: 'TR4' } });
  assert.ok(adminUser && roomTR1 && roomTR4, 'seeded admin user and rooms TR1 / TR4 exist');
  await cleanup();

  catA = await post('/asset-categories', { name: `${NAME} Laptops`, codePrefix: 'QTA' });
  catB = await post('/asset-categories', { name: `${NAME} Phones`, codePrefix: 'QTB' });
  bulk = await prisma.assetCategory.create({ data: { name: `${NAME} Bulk`, codePrefix: 'QTC', kind: 'physical' } });

  // The 2-asset fixture (the DoD's CSV paste) — Turkish and Arabic on purpose: the BOM's whole job.
  made.a1 = await post('/assets', {
    categoryId: catA.id,
    name: `${NAME} Şarj Aleti Ğüşi`,
    serialNumber: `P25A-SN-1-${RUN}`,
    roomId: roomTR1.id,
    condition: 'GOOD',
    notes: 'شاحن احتياطي — yedek şarj',
  });
  made.a2 = await post('/assets', {
    categoryId: catA.id,
    name: `${NAME} İkinci Dizüstü`,
    serialNumber: `P25A-SN-2-${RUN}`,
    roomId: roomTR1.id,
    condition: 'GOOD',
  });
  // Archived: hidden by hideDisposed, reachable by an explicit status, present in an unfiltered export.
  made.a3 = await post('/assets', { categoryId: catA.id, name: `${NAME} Hurda`, roomId: roomTR4.id, condition: 'DISPOSED' });
  // Another category: a category filter must keep it out of the A file.
  made.b1 = await post('/assets', { categoryId: catB.id, name: `${NAME} Telefon`, roomId: roomTR1.id, condition: 'FAIR' });
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── helpers ───────────────────────────── */

/** The file's lines, without the BOM and without the trailing empty string after the final CRLF. */
const csvLines = (text) => {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = body.split('\r\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};

/** One CSV line → its fields. Every field is quoted, so a comma inside a value never splits it. */
const csvCells = (line) => {
  assert.ok(line.startsWith('"') && line.endsWith('"'), `every field is quoted: ${line}`);
  return line.slice(1, -1).split('","');
};

/** The codes in a CSV body, isolates stripped, in file order. */
const csvCodes = (text) => csvLines(text).slice(1).map((line) => csvCells(line)[0].replaceAll(LRI, '').replaceAll(PDI, ''));

const codesOf = (rows) => rows.map((r) => r.code).sort();

/** GET /assets with the export's own query (minus format), so both sides see the same filter. */
async function listCodes(query) {
  const a = await as('admin');
  const r = await a.req('GET', `/assets?${query}&pageSize=100`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { codes: codesOf(r.body.data), total: r.body.meta.total };
}

/* ───────────────────────────── 1. the CSV file ───────────────────────────── */

test('CSV: BOM first, the contract header, and exactly N+1 lines for N assets', async () => {
  const a = await as('admin');
  // status=AVAILABLE leaves the disposed row out → exactly the 2-asset fixture.
  const r = await a.file(`/assets/export?format=csv&categoryId=${catA.id}&status=AVAILABLE&sort=code&order=asc`);
  assert.equal(r.status, 200, r.text.slice(0, 400));

  // UTF-8 BOM: the first three bytes, before anything else — without it Excel on Windows mangles Turkish.
  assert.deepEqual([...r.buffer.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the file starts with the UTF-8 BOM');
  assert.match(r.headers.get('content-type') ?? '', /^text\/csv; charset=utf-8/);
  assert.match(r.headers.get('content-disposition') ?? '', /^attachment; filename="assets-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.equal(r.headers.get('x-export-rows'), '2', 'the server says how many rows it wrote');

  const lines = csvLines(r.text);
  assert.equal(lines.length, 3, 'header + one line per asset');
  assert.deepEqual(csvCells(lines[0]), HEADERS, 'the header row is the contract column order');

  const codes = csvCodes(r.text);
  assert.deepEqual(codes, [made.a1.code, made.a2.code], 'both assets, sorted by code');

  // The Code cell: LRI … PDI around the code, so Arabic Excel lays it out LTR and reads it as a code.
  const firstRow = csvCells(lines[1]);
  assert.equal(firstRow[0], `${LRI}${made.a1.code}${PDI}`);
  assert.equal(firstRow.length, HEADERS.length, 'every row has all twelve columns');
  assert.equal(firstRow[1], catA.name, 'Category is the name, not the id');
  assert.equal(firstRow[7], 'TR1', 'Room is the code');
  assert.equal(firstRow[9], '1', 'Quantity is the asset qty');
  assert.match(firstRow[11], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, 'Created is ISO-8601 UTC');

  // Non-ASCII survives: the Turkish name and the Arabic note of the fixture.
  assert.ok(lines[1].includes('Şarj Aleti Ğüşi'), 'the Turkish name is intact');
  assert.ok(lines[1].includes('شاحن احتياطي'), 'the Arabic note is intact');
});

/* ───────────────────────────── 2. the filters are the list's own ───────────────────────────── */

test('filters: category, status and hideDisposed pick the same rows as GET /assets with the same query', async () => {
  const a = await as('admin');

  // category — the other category's asset is not in the A file
  const byCategory = await a.file(`/assets/export?categoryId=${catA.id}&sort=code&order=asc`);
  assert.equal(byCategory.status, 200, byCategory.text.slice(0, 400));
  assert.deepEqual(csvCodes(byCategory.text), [made.a1.code, made.a2.code, made.a3.code].sort(), 'the whole category, disposed included');
  assert.ok(!csvCodes(byCategory.text).includes(made.b1.code), 'another category is not in the file');

  const bOnly = await a.file(`/assets/export?categoryId=${catB.id}`);
  assert.deepEqual(csvCodes(bOnly.text), [made.b1.code], 'filtering by B returns only B');

  // status — an explicit status wins, so "Disposed" stays reachable
  const disposed = await a.file(`/assets/export?categoryId=${catA.id}&status=DISPOSED`);
  assert.deepEqual(csvCodes(disposed.text), [made.a3.code], 'status=DISPOSED returns the archived row');

  // hideDisposed — the inventory screen's default: the archived row is gone
  const hidden = await a.file(`/assets/export?categoryId=${catA.id}&hideDisposed=1&sort=code&order=asc`);
  assert.deepEqual(csvCodes(hidden.text), [made.a1.code, made.a2.code], 'hideDisposed drops the archived row');

  // ...and the same file is what the list shows for the same query: the where-builder is shared, not forked.
  const list = await listCodes(`categoryId=${catA.id}&hideDisposed=1&sort=code&order=asc`);
  assert.deepEqual(csvCodes(hidden.text), list.codes, 'the export and the list hold the same rows for the same filters');
  assert.equal(csvLines(hidden.text).length - 1, list.total, 'the file has exactly meta.total rows');

  // sort / order travel too
  const descending = await a.file(`/assets/export?categoryId=${catA.id}&sort=code&order=desc`);
  assert.deepEqual(csvCodes(descending.text), [made.a1.code, made.a2.code, made.a3.code].sort().reverse(), 'sort=code&order=desc is honoured');
});

/* ───────────────────────────── 3. authorization ───────────────────────────── */

test('a TEAM_LEADER gets 403, a MANAGER gets the file — the gate is reports:export', async () => {
  const leader = await as('tl.tr1');
  const forbidden = await leader.req('GET', `/assets/export?format=csv&categoryId=${catA.id}`);
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body));
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');
  assert.equal(forbidden.body.error.key, 'forbidden', 'the 403 carries the translatable identity');

  const manager = await as('manager');
  const allowed = await manager.file(`/assets/export?format=csv&categoryId=${catA.id}`);
  assert.equal(allowed.status, 200, allowed.text.slice(0, 400));
  assert.equal(csvCodes(allowed.text).length, 3, 'MANAGER has reports:export and gets the same rows as ADMIN');
});

/* ───────────────────────────── 4. the workbook ───────────────────────────── */

test('XLSX: one sheet named Assets, the contract header styled like the import template, one row per asset', async () => {
  const a = await as('admin');
  const r = await a.file(`/assets/export?format=xlsx&categoryId=${catA.id}&sort=code&order=asc`);
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.match(r.headers.get('content-type') ?? '', new RegExp(`^${XLSX_MIME.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
  assert.match(r.headers.get('content-disposition') ?? '', /^attachment; filename="assets-\d{4}-\d{2}-\d{2}\.xlsx"$/);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(r.buffer);
  assert.equal(wb.worksheets.length, 1, 'one sheet');
  const ws = wb.worksheets[0];
  assert.equal(ws.name, 'Assets', 'the sheet is named Assets');

  const header = ws.getRow(1);
  assert.deepEqual(header.values.slice(1), HEADERS, 'the header row is the contract column order');
  assert.equal(header.getCell(1).font?.bold, true, 'header is bold, like the import template');
  assert.equal(header.getCell(1).fill?.fgColor?.argb, 'FFDDEBF7', 'header carries the template fill');
  assert.equal(ws.views?.[0]?.state, 'frozen', 'the header row is frozen');
  assert.equal(ws.rowCount, 4, 'header + 3 assets');

  // Row 2 is the first asset by code — the same order as the CSV.
  const row = ws.getRow(2);
  assert.equal(row.getCell(1).value, made.a1.code, 'the code is a plain cell value (no isolates in a spreadsheet)');
  assert.equal(row.getCell(2).value, catA.name);
  assert.equal(row.getCell(3).value, `${NAME} Şarj Aleti Ğüşi`);
  assert.equal(row.getCell(4).value, `P25A-SN-1-${RUN}`);
  assert.equal(row.getCell(10).value, 1, 'Quantity is a number');
  assert.ok(row.getCell(12).value instanceof Date, 'Created is a real date cell, not text');
});

/* ───────────────────────────── 5. the 5000-row limit ───────────────────────────── */

test('a filter matching more than 5000 assets is refused with the keyed message — never a truncated file', async () => {
  const a = await as('admin');
  const total = 5001;
  await prisma.asset.createMany({
    data: Array.from({ length: total }, (_, i) => ({
      code: `QTC-${String(i + 1).padStart(5, '0')}-${RUN}`,
      categoryId: bulk.id,
      name: `${NAME} bulk ${i + 1}`,
      condition: 'GOOD',
      status: 'AVAILABLE',
    })),
  });

  const r = await a.req('GET', `/assets/export?format=csv&categoryId=${bulk.id}`);
  assert.equal(r.status, 400, 'over the limit is a 400, not a file missing rows');
  assert.equal(r.body.error.code, 'BAD_REQUEST');
  assert.equal(r.body.error.key, 'assetExportTooManyRows', 'the refusal is translatable');
  assert.deepEqual(r.body.error.params, { count: total, max: 5000 });
  assert.match(r.body.error.message, /5001 assets; the limit is 5000 rows/);
  assert.match(r.body.error.message, /Narrow the filter/, 'the message says what to do');
  assert.equal(r.body.data, undefined, 'no partial payload rides along');

  // The same rows under the limit still export: the boundary is a strict "more than".
  const under = await prisma.asset.count({ where: { categoryId: catA.id } });
  assert.ok(under <= 5000);
  const ok = await a.file(`/assets/export?format=csv&categoryId=${catA.id}`);
  assert.equal(ok.status, 200, ok.text.slice(0, 200));
});

/* ───────────────────────────── 6. the audit row ───────────────────────────── */

test('a successful export leaves an asset.export audit row with the filter summary and the row count', async () => {
  const a = await as('admin');
  const r = await a.file(`/assets/export?format=csv&categoryId=${catA.id}&status=AVAILABLE&sort=code&order=asc`);
  assert.equal(r.status, 200, r.text.slice(0, 400));

  const row = await prisma.auditLog.findFirst({ where: { action: 'asset.export' }, orderBy: { createdAt: 'desc' } });
  assert.ok(row, 'the export is audited');
  assert.equal(row.actorId, adminUser.id, 'the audit names the caller');
  assert.equal(row.targetType, 'Asset');
  assert.equal(row.targetId, null, 'one row for the query, not one per asset');
  assert.equal(row.meta.format, 'csv');
  assert.equal(row.meta.rows, 2, 'the row count is the number of lines written');
  assert.equal(row.meta.filters.categoryId, catA.id, 'the filter summary names what was asked');
  assert.equal(row.meta.filters.status, 'AVAILABLE');
  assert.equal(row.meta.filters.sort, 'code');
  assert.equal(row.meta.filters.order, 'asc');
  assert.equal(row.meta.filters.q, undefined, 'an unset filter is not in the summary');
});

/* ───────────────────────────── 7. validation ───────────────────────────── */

test('format is validated: an unknown one is a 400 VALIDATION_ERROR', async () => {
  const a = await as('admin');
  const r = await a.req('GET', `/assets/export?format=pdf`);
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  assert.ok(r.body.error.details.some((d) => d.path === 'format' && /csv, xlsx/.test(d.message)), JSON.stringify(r.body));
});
