'use strict';
/**
 * Phase 12 — card BE-L (docs/PHASE_12_LABEL_DESIGNER.md): GET/PUT /settings/label + GET /settings/label/fields.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL); the AppSetting row and the throw-away custom column are
 * reset through Prisma so the file can run twice. Point it at your own server + scratch database, never at the
 * dev server behind :4000 or at handovers_dev:
 *
 *   createdb p12_label
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p12_label?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3112 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3112 node --test tests/phase12.settings.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase12.settings.test.js needs BASE_URL (your own server, e.g. http://localhost:3112)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase12.settings.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to reset AppSetting rows on handovers_dev — use a scratch database');

const prisma = require('../src/db');
const { LABEL_SETTINGS_DEFAULTS } = require('../src/routes/settings.routes');

/* ───────────────────────────── tiny API client ───────────────────────────── */

const PW = { admin: 'Admin#12345', 'tl.tr1': 'Leader#12345' };

class Client {
  constructor() { this.cookies = {}; }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, path, { body } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies[pair.slice(0, i)] = v; else delete this.cookies[pair.slice(0, i)];
    }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
}

const sessions = new Map();
function as(username) {
  if (!sessions.has(username)) {
    sessions.set(username, (async () => {
      const c = new Client();
      const r = await c.req('POST', '/auth/login', { body: { username, password: PW[username] } });
      assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
      return c;
    })());
  }
  return sessions.get(username);
}

/* ───────────────────────────── the object from the contract ───────────────────────────── */

/** Defined literally (not imported) so a regression in the route's constant is caught, not mirrored. */
const DEFAULTS = {
  paper: { preset: '50x25', widthMm: 50, heightMm: 25, columns: 3, gapMm: 1, marginMm: 10 },
  qr: { sizeMm: 22, codeUnderQr: true },
  fields: { name: true, serialNumber: true, imei: true, customKeys: [] },
};

/** A valid non-default save: 70 × 40, 2 per row, QR 30 without the code under it, only name + two columns. */
const SAVED = {
  paper: { preset: '70x40', widthMm: 70, heightMm: 40, columns: 2, gapMm: 2, marginMm: 5 },
  qr: { sizeMm: 30, codeUnderQr: false },
  fields: { name: true, serialNumber: false, imei: false, customKeys: ['model', 'cpu'] },
};

const clone = (o) => structuredClone(o);

async function getSettings(client) {
  return (client ?? (await as('admin'))).req('GET', '/settings/label');
}
async function putSettings(body, client) {
  return (client ?? (await as('admin'))).req('PUT', '/settings/label', { body });
}

/** 400 VALIDATION_ERROR with a detail at `path` whose message contains `snippet`. */
function assertValidationError(r, path, snippet, label = '') {
  const where = label ? `${label}: ` : '';
  assert.equal(r.status, 400, `${where}${JSON.stringify(r.body)}`);
  assert.equal(r.body.error.code, 'VALIDATION_ERROR', `${where}${JSON.stringify(r.body)}`);
  assert.ok(Array.isArray(r.body.error.details), `${where}details missing: ${JSON.stringify(r.body)}`);
  assert.ok(
    r.body.error.details.some((d) => d.path === path && (!snippet || d.message.includes(snippet))),
    `${where}expected a detail at "${path}" mentioning "${snippet}": ${JSON.stringify(r.body.error.details)}`,
  );
}

/* ───────────────────────────── fixtures + cleanup ───────────────────────────── */

const RUN = Date.now().toString(36);
let category; // Computers — the category the throw-away column is added to
let addedFieldId;
let addedFieldKey;

before(async () => {
  await prisma.appSetting.deleteMany({ where: { key: 'label' } }); // no row → GET must answer with the defaults
});

after(async () => {
  const a = await as('admin');
  if (addedFieldId) await a.req('DELETE', `/asset-categories/fields/${addedFieldId}`); // 404 once gone — fine
  await prisma.appSetting.deleteMany({ where: { key: 'label' } });
  await prisma.$disconnect();
});

async function computersCategory() {
  if (category) return category;
  const a = await as('admin');
  const r = await a.req('GET', '/asset-categories?includeInactive=true');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  category = r.body.flat.find((c) => c.name === 'Computers');
  assert.ok(category, 'seed category Computers');
  return category;
}

/* ───────────────────────────── GET /settings/label ───────────────────────────── */

test('GET /settings/label without a saved row answers with the contract defaults', async () => {
  const r = await getSettings();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data, DEFAULTS);
  // The exported constant the route and the frontend fallback rely on is the same object.
  assert.deepEqual(LABEL_SETTINGS_DEFAULTS, DEFAULTS);
});

test('GET /settings/label requires a session (401 without cookies)', async () => {
  const anonymous = new Client();
  assert.equal((await anonymous.req('GET', '/settings/label')).status, 401);
});

/* ───────────────────────────── PUT /settings/label ───────────────────────────── */

test('PUT /settings/label as ADMIN saves; GET (as admin and as a team leader) reads it back', async () => {
  const put = await putSettings(SAVED);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual(put.body.data, SAVED); // responds with what was saved

  const got = await getSettings();
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.deepEqual(got.body.data, SAVED); // persisted, not just echoed

  const tl = await as('tl.tr1'); // read is open to every signed-in role
  const readBack = await getSettings(tl);
  assert.equal(readBack.status, 200, JSON.stringify(readBack.body));
  assert.deepEqual(readBack.body.data, SAVED);
});

test('PUT /settings/label as TEAM_LEADER is 403 and changes nothing', async () => {
  const before = await getSettings();
  const r = await putSettings(DEFAULTS, await as('tl.tr1'));
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'FORBIDDEN');
  const unchanged = await getSettings();
  assert.deepEqual(unchanged.body.data, before.body.data);
});

test('PUT /settings/label: every contract range is enforced with a helpful 400', async () => {
  const cases = [
    ['width too small', (s) => { s.paper.widthMm = 19; }, 'paper.widthMm', '20'],
    ['width too large', (s) => { s.paper.widthMm = 211; }, 'paper.widthMm', '210'],
    ['height too small', (s) => { s.paper.heightMm = 11; }, 'paper.heightMm', '12'],
    ['height too large', (s) => { s.paper.heightMm = 121; }, 'paper.heightMm', '120'],
    ['columns zero', (s) => { s.paper.columns = 0; }, 'paper.columns', '1 and 6'],
    ['columns too many', (s) => { s.paper.columns = 7; }, 'paper.columns', '1 and 6'],
    ['gap too large', (s) => { s.paper.gapMm = 11; }, 'paper.gapMm', '10'],
    ['negative margin', (s) => { s.paper.marginMm = -1; }, 'paper.marginMm', '0'],
    ['margin too large', (s) => { s.paper.marginMm = 26; }, 'paper.marginMm', '25'],
    ['qr too small', (s) => { s.qr.sizeMm = 11; }, 'qr.sizeMm', '12'],
    ['qr too large', (s) => { s.qr.sizeMm = 41; }, 'qr.sizeMm', '40'],
    ['qr taller than the label', (s) => { s.paper.heightMm = 25; s.qr.sizeMm = 40; }, 'qr.sizeMm', '23'],
    ['unknown paper preset', (s) => { s.paper.preset = 'A4'; }, 'paper.preset', 'Allowed'],
    ['too many custom keys', (s) => { s.fields.customKeys = Array.from({ length: 41 }, (_, i) => `k${i}`); }, 'fields.customKeys', '40'],
    ['duplicate custom keys', (s) => { s.fields.customKeys = ['model', 'model']; }, 'fields.customKeys', 'repeat'],
    ['unknown top-level key', (s) => { s.paper.a4 = true; }, 'paper', 'Unrecognized'],
  ];
  for (const [label, mutate, path, snippet] of cases) {
    const body = clone(SAVED);
    mutate(body);
    assertValidationError(await putSettings(body), path, snippet, label);
  }

  const unknown = clone(SAVED);
  const unknownKey = `p12_${RUN}_not_a_column`;
  unknown.fields.customKeys = ['model', unknownKey];
  const r = await putSettings(unknown);
  assertValidationError(r, 'fields.customKeys', unknownKey, 'unknown custom key');
  assert.match(r.body.error.message, /unknown custom field/i);
  assert.ok(r.body.error.message.includes(unknownKey), `message names the key: ${r.body.error.message}`);

  // Nothing above wrote: the last good save is still the stored object.
  const still = await getSettings();
  assert.deepEqual(still.body.data, SAVED);
});

/* ───────────────────────────── GET /settings/label/fields ───────────────────────────── */

test('GET /settings/label/fields is the union of the custom columns, one entry per key, sorted by label', async () => {
  const a = await as('admin');
  const r = await a.req('GET', '/settings/label/fields');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rows = r.body.data;
  assert.ok(Array.isArray(rows) && rows.length > 0, 'seeded custom columns are listed');

  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['categories', 'key', 'label', 'type'], `shape of ${row.key}`);
    assert.ok(row.categories.length > 0, `${row.key} names at least one category`);
  }
  // One checkbox per key, never one per category…
  assert.equal(new Set(rows.map((x) => x.key)).size, rows.length, 'keys are unique');
  // …sorted by label for a stable panel.
  const labels = rows.map((x) => x.label);
  assert.deepEqual(labels, [...labels].sort((x, y) => x.localeCompare(y)));

  const byKey = new Map(rows.map((x) => [x.key, x]));
  // `model`, `cpu`, `ram_gb`, `disk`, `gpu` are defined on both hardware categories: one entry, two categories.
  assert.deepEqual(byKey.get('model'), { key: 'model', label: 'Model', type: 'string', categories: ['Computers', 'Laptops', 'Printers'] });
  assert.deepEqual(byKey.get('cpu'), { key: 'cpu', label: 'CPU', type: 'string', categories: ['Computers', 'Laptops'] });
  assert.deepEqual(byKey.get('ram_gb').categories, ['Computers', 'Laptops']);
  assert.equal(byKey.get('ram_gb').type, 'number');
  // Phone-only columns stay on Phones.
  assert.deepEqual(byKey.get('purchase_date').categories, ['Phones']);
  assert.equal(byKey.get('purchase_date').type, 'date');

  const tl = await as('tl.tr1'); // any signed-in role may load the checkbox list
  assert.equal((await tl.req('GET', '/settings/label/fields')).status, 200);
});

test('GET /settings/label/fields reflects a newly added category column, and PUT accepts its key', async () => {
  const a = await as('admin');
  const cat = await computersCategory();

  addedFieldKey = `p12_${RUN}`;
  const created = await a.req('POST', `/asset-categories/${cat.id}/fields`, {
    body: { key: addedFieldKey, label: `P12 ${RUN} RAM speed`, type: 'string' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  addedFieldId = created.body.data.id;

  const fields = await a.req('GET', '/settings/label/fields');
  assert.equal(fields.status, 200, JSON.stringify(fields.body));
  const entry = fields.body.data.find((x) => x.key === addedFieldKey);
  assert.deepEqual(entry, { key: addedFieldKey, label: `P12 ${RUN} RAM speed`, type: 'string', categories: ['Computers'] });

  // The new key is now a known key: it may be selected…
  const withNew = clone(SAVED);
  withNew.fields.customKeys = ['model', 'cpu', addedFieldKey];
  const saved = await putSettings(withNew);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual((await getSettings()).body.data.fields.customKeys, ['model', 'cpu', addedFieldKey]);

  // …and disappears from the picker (and from valid keys) once the column is deleted.
  assert.equal((await a.req('DELETE', `/asset-categories/fields/${addedFieldId}`)).status, 204);
  addedFieldId = undefined;
  const afterDelete = await a.req('GET', '/settings/label/fields');
  assert.equal(afterDelete.body.data.find((x) => x.key === addedFieldKey), undefined);
  const rejected = await putSettings(withNew);
  assertValidationError(rejected, 'fields.customKeys', addedFieldKey);
});
