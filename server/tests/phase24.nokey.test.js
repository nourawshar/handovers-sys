'use strict';
/**
 * Phase 24 — card BE-24D (docs/PHASE_24_IMPORT_COLUMNS.md §2): a row with no serial number and no IMEI must be
 * FLAGGED, not silently duplicated.
 *
 * Found while checking the owner's real workbook against the BE-24B upsert: 23 of his 142 rows carry neither a
 * serial number nor an IMEI (most of them have no Code column either), so they have NO match key. The first import
 * creates them — a second import cannot find them again and creates 23 more. The owner re-imports, sees duplicates
 * and reasonably concludes the upsert is broken. This suite proves the fix end to end over the real API:
 *
 *   - the preview still classifies such a row as `create` (refusing it would lose the asset) but marks it
 *     `noKey: true`, carries the keyed warning `importRowNoKey` on the row, and the summary counts it in
 *     `withoutKey`; a row WITH a key is neither flagged nor counted;
 *   - importing twice WITHOUT `matchByName` really does duplicate the row — and the apply reports the warning on
 *     both runs, so a client that skips the preview still learns why;
 *   - importing twice WITH `matchByName: true` (opt-in, default OFF) updates the existing asset on the second run:
 *     `created: 0, updated: 1`, one asset, refreshed values, audit `matchedBy: 'name'`;
 *   - the name pass needs EXACTLY ONE candidate in the same category AND the same room: two same-named assets stay
 *     a create with "several assets share this name", and a same-named asset in another room is not a candidate at
 *     all;
 *   - a row that HAS a key (a serial) never falls back to its name — the key always wins, and a new serial creates a
 *     new asset even when the name already exists;
 *   - the summary shape is unchanged when no row lacks a key (`withoutKey` is omitted, like `warnings`).
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and resets its own rows through Prisma, so the file can be run
 * twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   node /path/to/mkdb.cjs p24d
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p24d?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3121 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3121 node --test tests/phase24.nokey.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase24.nokey.test.js needs BASE_URL (your own server, e.g. http://localhost:3121)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase24.nokey.test.js needs DATABASE_URL (your own scratch database)');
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

/* ───────────────────────────── workbook helper ───────────────────────────── */

/** A one-sheet Data workbook: header row + rows, no styling — the shape a hand-made sheet has. */
async function makeWorkbook(headers, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.getRow(1).values = headers;
  rows.forEach((row, i) => ws.getRow(i + 2).values = row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* ───────────────────────────── fixtures ───────────────────────────── */

const PREFIX = 'P24D NoKey'; // every asset this suite creates starts with this
const RUN = String(Date.now()).slice(-6);

let phones; // seeded Phones
let tr1;
let tr4;
let adminUser;

async function category(name) {
  const a = await admin();
  const r = await a.req('GET', '/asset-categories?includeInactive=true');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const hit = r.body.flat.find((c) => c.name === name);
  assert.ok(hit, `seed category ${name}`);
  return hit;
}

async function cleanup() {
  const assets = await prisma.asset.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } });
  const extra = await prisma.asset.findMany({ where: { code: { startsWith: 'P24D-' } }, select: { id: true } });
  const all = [...new Set([...assets, ...extra].map((a) => a.id))];
  if (all.length) {
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assetId: { in: all } } });
    await prisma.assignmentItem.deleteMany({ where: { assetId: { in: all } } });
    await prisma.assignment.deleteMany({ where: { assetId: { in: all } } });
    await prisma.account.deleteMany({ where: { assetId: { in: all } } });
    await prisma.photo.deleteMany({ where: { assetId: { in: all } } });
    await prisma.asset.deleteMany({ where: { id: { in: all } } });
  }
  await prisma.auditLog.deleteMany({ where: { action: { in: ['import.apply', 'import.update'] } } });
}

before(async () => {
  const a = await admin();
  phones = await category('Phones');
  adminUser = await prisma.user.findFirst({ where: { username: 'admin' } });
  tr1 = await prisma.room.findUnique({ where: { code: 'TR1' } });
  tr4 = await prisma.room.findUnique({ where: { code: 'TR4' } });
  assert.ok(adminUser && tr1 && tr4, 'seeded admin user and rooms TR1 / TR4 exist');
  await cleanup();
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. the preview flags the row ───────────────────────────── */

test('preview: a row with no code, no serial and no IMEI is still a create — flagged noKey with a keyed warning, counted in withoutKey', async () => {
  const a = await admin();
  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'Condition', 'Room'],
    [
      [`${PREFIX} Flagged`, '', 'GOOD', 'TR1'], // no key at all
      [`${PREFIX} Keyed`, `SN-P24D-KEY-${RUN}`, 'GOOD', 'TR1'], // a serial: a key
    ],
  );

  const r = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { rows, summary } = r.body.data;

  assert.deepEqual(rows.map((x) => x.action), ['create', 'create'], 'a no-key row is not refused — refusing it would lose the asset');
  assert.deepEqual(
    summary,
    { rows: 2, willCreate: 2, willUpdate: 0, willRestore: 0, errors: 0, skipped: 0, withoutKey: 1 },
    'the summary counts the rows without a key',
  );

  const flagged = rows[0];
  assert.equal(flagged.noKey, true, 'the row says it has no match key');
  assert.equal(flagged.warnings.length, 1, JSON.stringify(flagged));
  assert.deepEqual(flagged.warnings[0], {
    column: null,
    key: 'importRowNoKey',
    params: {},
    message: 'no serial or IMEI — this row cannot be matched, so importing it again creates a duplicate',
  });

  const keyed = rows[1];
  assert.equal(keyed.noKey, undefined, 'a row with a serial number has a key');
  assert.equal(keyed.warnings, undefined, 'nothing to warn about');
});

/* ───────────────────────────── 2. twice without matchByName → a duplicate, said out loud ───────────────────────────── */

test('import twice without matchByName: the second import creates the same row again and the warning is on both applies', async () => {
  const a = await admin();
  const name = `${PREFIX} Duplicate ${RUN}`;
  const sheet = await makeWorkbook(['Name*', 'Condition', 'Room', 'Notes'], [[name, 'GOOD', 'TR1', 'ilk']]);

  const first = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.created, 1, JSON.stringify(first.body.data));
  assert.equal(first.body.data.updated, 0);
  assert.equal(first.body.data.errors.length, 0);
  assert.equal(first.body.data.warnings.length, 1, 'the apply reports the no-key warning too');
  assert.equal(first.body.data.warnings[0].row, 2);
  assert.equal(first.body.data.warnings[0].warnings[0].key, 'importRowNoKey');

  // The trap this card is about: the same sheet, imported again, cannot find the row it created.
  const second = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.data.created, 1, 'this is the duplicate the owner would see');
  assert.equal(second.body.data.updated, 0);
  assert.equal(second.body.data.warnings[0].warnings[0].key, 'importRowNoKey', 'the second apply warns as well');

  const made = await prisma.asset.findMany({ where: { name }, orderBy: { createdAt: 'asc' } });
  assert.equal(made.length, 2, 'two assets: the provenance of the bug — without matchByName a second import duplicates');
  assert.notEqual(made[0].code, made[1].code, 'each create takes a new generated code');
});

/* ───────────────────────────── 3. twice WITH matchByName → the second run updates ───────────────────────────── */

test('import twice with matchByName: the second run updates the one asset it created — created 0, updated 1', async () => {
  const a = await admin();
  const name = `${PREFIX} Name Pass ${RUN}`;
  const serial = '';
  const headers = ['Name*', 'Serial number', 'Condition', 'Room', 'Notes'];

  const first = await a.upload('/import/apply', await makeWorkbook(headers, [[name, serial, 'GOOD', 'TR4', 'ilk']]), {
    type: 'assets',
    categoryId: phones.id,
    matchByName: 'true',
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.created, 1, 'nothing exists yet, so the opt-in pass finds nothing either');
  assert.equal(first.body.data.updated, 0);

  const created = await prisma.asset.findFirst({ where: { name } });
  assert.ok(created, 'the asset exists');

  // Second import: the same sheet, one note changed. The row has no key, so the name pass finds exactly one
  // candidate (same category, same room) and it is an update — no duplicate.
  const second = await makeWorkbook(headers, [[name, serial, 'FAIR', 'TR4', 'ikinci']]);
  const preview = await a.upload('/import/preview', second, { type: 'assets', categoryId: phones.id, matchByName: 'true' });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const row = preview.body.data.rows[0];
  assert.equal(row.action, 'update', JSON.stringify(row));
  assert.equal(row.matchedBy, 'name', 'the second pass matched by name + room');
  assert.equal(row.noKey, true, 'the row still carries no key — the flag stays on it');
  assert.equal(row.warnings, undefined, 'a matched row is not going to duplicate anything, so no warning');
  assert.equal(row.asset.id, created.id);
  assert.ok(row.fields.includes('notes') && row.fields.includes('condition'), JSON.stringify(row.fields));
  assert.deepEqual(
    preview.body.data.summary,
    { rows: 1, willCreate: 0, willUpdate: 1, willRestore: 0, errors: 0, skipped: 0, withoutKey: 1 },
    'withoutKey counts the row even though it updates',
  );

  const applied = await a.upload('/import/apply', second, { type: 'assets', categoryId: phones.id, matchByName: 'true' });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(
    { created: applied.body.data.created, updated: applied.body.data.updated },
    { created: 0, updated: 1 },
    JSON.stringify(applied.body.data),
  );
  assert.equal(applied.body.data.warnings, undefined, 'an updated row warns about nothing');

  const after = await prisma.asset.findUnique({ where: { id: created.id } });
  assert.equal(after.notes, 'ikinci', 'the update wrote the changed cell');
  assert.equal(after.condition, 'FAIR');
  assert.equal(await prisma.asset.count({ where: { name } }), 1, 'still exactly one asset with that name — no duplicate');

  const auditRow = await prisma.auditLog.findFirst({ where: { action: 'import.update', targetId: created.id }, orderBy: { createdAt: 'desc' } });
  assert.ok(auditRow, 'the update is audited');
  assert.equal(auditRow.meta.matchedBy, 'name', 'the audit says the row was matched by name');
});

/* ───────────────────────────── 4. ambiguity and the room rule ───────────────────────────── */

test('two same-named assets + matchByName: never guessed — still a create with "several assets share this name"', async () => {
  const a = await admin();
  const name = `${PREFIX} Ambiguous ${RUN}`;
  // Two assets of the same name, same category, same room: there is no way to tell which one the sheet means.
  for (const i of [1, 2]) {
    await prisma.asset.create({
      data: { code: `P24D-AMB-${i}-${RUN}`, categoryId: phones.id, name, condition: 'GOOD', roomId: tr4.id },
    });
  }

  const sheet = await makeWorkbook(['Name*', 'Room', 'Notes'], [[name, 'TR4', 'üçüncü']]);
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id, matchByName: 'true' });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const row = preview.body.data.rows[0];
  assert.equal(row.action, 'create', 'two candidates are never guessed into an update');
  assert.equal(row.noKey, true);
  const ambiguous = row.warnings.find((w) => w.key === 'importNameAmbiguous');
  assert.ok(ambiguous, `the row says why it stayed a create: ${JSON.stringify(row.warnings)}`);
  assert.match(ambiguous.message, /several assets share this name/);
  assert.deepEqual(ambiguous.params, { count: 2 });
  assert.ok(row.warnings.some((w) => w.key === 'importRowNoKey'), 'the no-key warning is still there');

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id, matchByName: 'true' });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1, 'the row is created — an ambiguous name is not a reason to refuse it');
  assert.equal(applied.body.data.updated, 0);
  assert.equal(await prisma.asset.count({ where: { name } }), 3);

  // The same name in ANOTHER room is not a candidate: the room is part of the identity of a no-key row.
  const otherRoom = await makeWorkbook(['Name*', 'Room'], [[name, 'TR1']]);
  const preview2 = await a.upload('/import/preview', otherRoom, { type: 'assets', categoryId: phones.id, matchByName: 'true' });
  assert.equal(preview2.status, 200, JSON.stringify(preview2.body));
  const row2 = preview2.body.data.rows[0];
  assert.equal(row2.action, 'create', 'a TR4 asset is not updated by a TR1 row');
  assert.equal(row2.warnings.some((w) => w.key === 'importNameAmbiguous'), false, 'no ambiguity: zero candidates in TR1');
  assert.equal(row2.warnings[0].key, 'importRowNoKey');
});

/* ───────────────────────────── 5. the key always wins ───────────────────────────── */

test('a row that HAS a serial never falls back to name matching — a new serial creates a new asset, even with the same name', async () => {
  const a = await admin();
  const name = `${PREFIX} Serial Wins ${RUN}`;
  const existing = await prisma.asset.create({
    data: { code: `P24D-SW-${RUN}`, categoryId: phones.id, name, serialNumber: `SN-P24D-OLD-${RUN}`, condition: 'GOOD', roomId: tr1.id, notes: 'dokunulmamalı' },
  });

  const sheet = await makeWorkbook(
    ['Name*', 'Serial number', 'Room', 'Notes'],
    [[name, `SN-P24D-NEW-${RUN}`, 'TR1', 'yeni cihaz']],
  );
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId: phones.id, matchByName: 'true' });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const row = preview.body.data.rows[0];
  assert.equal(row.action, 'create', 'the serial is a key and it matches nothing — the name is never consulted');
  assert.equal(row.noKey, undefined, 'a keyed row is not flagged');
  assert.equal(row.warnings, undefined);
  assert.deepEqual(
    preview.body.data.summary,
    { rows: 1, willCreate: 1, willUpdate: 0, willRestore: 0, errors: 0, skipped: 0 },
    'withoutKey is omitted when no row lacks a key — the phase-14 summary shape is untouched',
  );

  const applied = await a.upload('/import/apply', sheet, { type: 'assets', categoryId: phones.id, matchByName: 'true' });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1);
  assert.equal(applied.body.data.updated, 0);

  const untouched = await prisma.asset.findUnique({ where: { id: existing.id } });
  assert.equal(untouched.serialNumber, `SN-P24D-OLD-${RUN}`, 'the existing asset was not the target');
  assert.equal(untouched.notes, 'dokunulmamalı');
  const made = await prisma.asset.findMany({ where: { name } });
  assert.equal(made.length, 2, 'two assets with the same name, different serials — the key decided');
  assert.deepEqual(made.map((m) => m.serialNumber).sort(), [`SN-P24D-NEW-${RUN}`, `SN-P24D-OLD-${RUN}`]);
});
