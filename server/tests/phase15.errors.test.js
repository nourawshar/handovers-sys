'use strict';
/**
 * Phase 15 — card BE-E (docs/PHASE_15_OPERATIONS.md §1): translatable server errors.
 *
 * A converted error answers with a human English `message` (unchanged, byte for byte) AND a translatable identity
 * `key` + `params`; a per-field failure inside `details[]` may carry its own key/params. An unconverted error keeps
 * working exactly as before and has no `key` at all (the fallback path).
 *
 * Talks to a RUNNING server over HTTP (BASE_URL) and can be re-run: every fixture carries this run's tag and the
 * `after()` hook hands the assignments back and deletes what it created. Point it at your own server + scratch
 * database, never at the dev server behind :4000:
 *
 *   createdb p15_errors
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p15_errors?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3150 node src/server.js &
 *   BASE_URL=http://localhost:3150 node --test tests/phase15.errors.test.js
 *
 * Needs the standard seed (logins admin / tl.tr1, rooms TR1, the "Banko" and "Call Center" departments, the Phones /
 * Laptops / Charger Adapters categories).
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { Prisma } = require('@prisma/client');
const { ERROR_MESSAGES, ERROR_KEYS, errorText } = require('../src/utils/errorKeys');
const { errorHandler } = require('../src/middleware/error');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase15.errors.test.js needs BASE_URL (your own server, e.g. http://localhost:3150)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PW = { admin: 'Admin#12345', 'tl.tr1': 'Leader#12345' };

/* ───────────────────────────── tiny API client ───────────────────────────── */

class Client {
  constructor() { this.cookies = {}; }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  takeCookies(res) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies[pair.slice(0, i)] = v; else delete this.cookies[pair.slice(0, i)];
    }
  }
  parse(text) { try { return JSON.parse(text); } catch { return text; } }
  async req(method, path, { body, headers: extra } = {}) {
    const headers = { Cookie: this.cookieHeader(), ...extra };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    this.takeCookies(res);
    return { status: res.status, body: this.parse(await res.text()) };
  }
  /** multipart upload: `file` plus text fields. */
  async upload(path, buffer, fields = {}, filename = 'file.bin', type = XLSX) {
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type }), filename);
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    const res = await fetch(`${BASE}/api/v1${path}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: fd });
    this.takeCookies(res);
    return { status: res.status, body: this.parse(await res.text()) };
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
const admin = () => as('admin');

/* ───────────────────────────── the shape every converted error must have ───────────────────────────── */

/**
 * Assert one converted error: status, code, key, params (exactly) and the human message — the message is written
 * LITERALLY here (not read back from the registry), so a change to the English text fails this test.
 */
function assertConverted(res, { status, code, key, params = {}, message }) {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.error.code, code, JSON.stringify(res.body));
  assert.equal(res.body.error.key, key, `key: ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body.error.params, params, `params: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.error.message, message, 'the human message must not change');
  // …and it must be the registry's own text for that key, so a translator's default cannot drift from the message.
  assert.equal(errorText(key, params), message, `registry text for ${key}`);
}

/** Assert that an error has NO translatable identity — the pre-Phase-15 fallback. */
function assertUnconverted(res, { status, code, message }) {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.error.code, code, JSON.stringify(res.body));
  assert.equal(res.body.error.message, message, JSON.stringify(res.body));
  assert.equal('key' in res.body.error, false, `no key on an unconverted error: ${JSON.stringify(res.body)}`);
  assert.equal('params' in res.body.error, false, `no params on an unconverted error: ${JSON.stringify(res.body)}`);
}

/* ───────────────────────────── fixtures + cleanup ───────────────────────────── */

const RUN = Date.now().toString(36);
let seq = 0;
const uid = () => `${RUN}-${++seq}`;
const UNKNOWN_ID = '11111111-1111-4111-8111-111111111111'; // a well-formed uuid that exists nowhere
/** A unique n-digit IMEI-shaped number (14–17 digits, as the API demands). */
let imeiSeq = 0;
const digits = (n = 15) => String(Date.now()).slice(-10) + String(++imeiSeq).padStart(n - 10, '0');
/** A fresh 2-letter code prefix (the API allows 2–5 capital letters). */
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const newPrefix = () => `P${LETTERS[seq % 26]}${LETTERS[(seq * 7) % 26]}`;
const made = { assignments: [], assets: [], employees: [], accounts: [], categories: [] };

after(async () => {
  const a = await admin();
  for (const id of made.assignments) await a.req('POST', `/assignments/${id}/return`, { body: { returnCondition: 'GOOD' } }); // 409 once returned — fine
  for (const id of made.accounts) await a.req('DELETE', `/accounts/${id}`);
  for (const id of made.employees) await a.req('DELETE', `/employees/${id}`);
  for (const id of made.assets) await a.req('DELETE', `/assets/${id}`); // Phase 17: archives (200); 409 while still held — fine
  // …and the archived rows keep their category in use, so the cleanup screen has to purge them before the category
  // can go. Best effort: an asset with handover history is blocked from a purge and its category simply stays.
  for (const id of made.categories) {
    if ((await a.req('DELETE', `/asset-categories/${id}`)).status === 409) {
      await a.req('POST', '/admin/purge/apply', { body: { entity: 'assets', filter: { categoryId: id }, confirm: 'DELETE' } });
      await a.req('DELETE', `/asset-categories/${id}`);
    }
  }
});

let worldPromise;
function world() {
  worldPromise ??= (async () => {
    const a = await admin();
    const cats = (await a.req('GET', '/asset-categories?includeInactive=true')).body.flat;
    const rooms = (await a.req('GET', '/rooms')).body.data;
    const depts = (await a.req('GET', '/departments')).body.data;
    const pick = (rows, key, what) => (value) => {
      const r = rows.find((x) => x[key] === value);
      assert.ok(r, `seed ${what} ${value}`);
      return r;
    };
    return { cat: pick(cats, 'name', 'category'), room: pick(rooms, 'code', 'room'), dept: pick(depts, 'name', 'department') };
  })();
  return worldPromise;
}

async function post(path, body, expected = 201, bucket) {
  const a = await admin();
  const r = await a.req('POST', path, { body });
  assert.equal(r.status, expected, `POST ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  if (bucket && r.status === 201) bucket.push(r.body.data.id);
  return r;
}

async function newEmployee(label, departmentTeamId) {
  const r = await post('/employees', { fullName: `P15E ${RUN} ${label}`, departmentTeamId }, 201, made.employees);
  return r.body.data;
}

async function newAsset(category, label, extra = {}) {
  const w = await world();
  const r = await post('/assets', { categoryId: w.cat(category).id, name: `P15E ${RUN} ${label}`, condition: 'GOOD', ...extra }, 201, made.assets);
  return r.body.data;
}

const newPhone = (label, extra = {}) => newAsset('Phones', label, extra);

async function newAccount(fields) {
  const r = await post('/accounts', { password: 'P15Pass#12345', ...fields }, 201, made.accounts);
  return r.body.data;
}

/** A one-sheet "Data" workbook: header row + rows. */
async function makeWorkbook(headers, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.getRow(1).values = headers;
  rows.forEach((row, i) => { ws.getRow(i + 2).values = row; });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* ───────────────────────────── 1. auth ───────────────────────────── */

test('auth: bad credentials, bad token, no session and a permission refusal are all translatable', async () => {
  const anon = new Client();

  assertConverted(await anon.req('POST', '/auth/login', { body: { username: 'admin', password: 'nope' } }), {
    status: 401,
    code: 'INVALID_CREDENTIALS',
    key: 'invalidCredentials',
    message: 'Invalid username or password',
  });

  assertConverted(await anon.req('POST', '/auth/refresh'), {
    status: 401,
    code: 'NO_REFRESH_TOKEN',
    key: 'noRefreshToken',
    message: 'Missing refresh token',
  });

  assertConverted(await anon.req('GET', '/assets'), {
    status: 401,
    code: 'UNAUTHORIZED',
    key: 'authRequired',
    message: 'Authentication required',
  });

  assertConverted(await anon.req('GET', '/assets', { headers: { Authorization: 'Bearer not-a-token' } }), {
    status: 401,
    code: 'UNAUTHORIZED',
    key: 'invalidToken',
    message: 'Invalid access token',
  });

  // RBAC: a team leader may read but never write.
  const tl = await as('tl.tr1');
  assertConverted(await tl.req('POST', '/assets', { body: {} }), {
    status: 403,
    code: 'FORBIDDEN',
    key: 'forbidden',
    message: 'You do not have permission to perform this action',
  });
});

/* ───────────────────────────── 2. assets ───────────────────────────── */

test('assets: not found, room not found, duplicate IMEI and category in use carry key + params', async () => {
  const a = await admin();
  const w = await world();

  assertConverted(await a.req('GET', `/assets/${UNKNOWN_ID}`), {
    status: 404,
    code: 'NOT_FOUND',
    key: 'assetNotFound',
    message: 'Asset not found',
  });

  // An unknown room is named on the field — and its details entry keeps the shape Phase 10 pinned
  // (`[{ path, message }]` only), so the older suites keep passing while the envelope carries the key.
  const unknownRoom = await a.req('POST', '/assets', {
    body: { categoryId: w.cat('Laptops').id, name: `P15E ${RUN} room`, condition: 'GOOD', roomId: UNKNOWN_ID },
  });
  assertConverted(unknownRoom, {
    status: 400,
    code: 'BAD_REQUEST',
    key: 'roomNotFound',
    message: 'Room not found',
  });
  assert.deepEqual(unknownRoom.body.error.details, [{ path: 'roomId', message: 'Room not found' }]);

  // Duplicate IMEI — the Prisma P2002 handler converts it, message unchanged.
  const imei = digits(15);
  await newPhone('imei first', { phone: { imei } });
  assertConverted(await post('/assets', { categoryId: w.cat('Phones').id, name: `P15E ${RUN} imei dup`, condition: 'GOOD', phone: { imei } }, 409), {
    status: 409,
    code: 'UNIQUE_VIOLATION',
    key: 'duplicateImei',
    params: { fields: ['IMEI'] },
    message: 'This IMEI is already used by another phone — each phone needs its own IMEI',
  });

  // A category that still holds assets cannot be deleted (nothing is written either way). Its own fixture, so the
  // counts in the sentence are this run's, not the seed's.
  const category = await post('/asset-categories', { name: `P15E ${RUN} cat`, codePrefix: newPrefix() }, 201, made.categories);
  const inCat = await post('/assets', { categoryId: category.body.data.id, name: `P15E ${RUN} in cat`, condition: 'GOOD' }, 201, made.assets);
  assertConverted(await a.req('DELETE', `/asset-categories/${category.body.data.id}`), {
    status: 409,
    code: 'CONFLICT',
    key: 'categoryInUse',
    params: { assets: 1, children: 0 },
    message: 'Category is in use (1 asset(s), 0 subcategorie(s)); deactivate it instead (PATCH isActive=false)',
  });

  // Phase 17: DELETE /assets/:id archives — the row survives as DISPOSED, so the category is STILL in use and the
  // refusal keeps naming it. `assets: 1` still holds because the count includes archived rows.
  const archived = await a.req('DELETE', `/assets/${inCat.body.data.id}`);
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.data.archived, true);
  assert.equal(archived.body.data.status, 'DISPOSED');
  assertConverted(await a.req('DELETE', `/asset-categories/${category.body.data.id}`), {
    status: 409,
    code: 'CONFLICT',
    key: 'categoryInUse',
    params: { assets: 1, children: 0 },
    message: 'Category is in use (1 asset(s), 0 subcategorie(s)); deactivate it instead (PATCH isActive=false)',
  });

  // …and it goes away once the category is empty again. Only Settings → "Clean up old data" destroys the archived
  // row (no history on that asset, so it is a purge candidate); after that the same DELETE answers 204.
  const purged = await a.req('POST', '/admin/purge/apply', {
    body: { entity: 'assets', filter: { status: ['DISPOSED'], categoryId: category.body.data.id }, confirm: 'DELETE' },
  });
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  assert.equal(purged.body.data.deleted, 1, JSON.stringify(purged.body.data));
  made.assets = made.assets.filter((id) => id !== inCat.body.data.id);
  assert.equal((await a.req('DELETE', `/asset-categories/${category.body.data.id}`)).status, 204);
  made.categories = made.categories.filter((id) => id !== category.body.data.id);
});

test('assets: the P2002 mapping for a serial number is translatable too (middleware, no live constraint)', async () => {
  // `serialNumber` is not unique in the schema any more, so the mapping is exercised directly: this is the exact
  // envelope a P2002 on that column produces.
  const envelope = (target) => {
    const res = { statusCode: null, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    errorHandler(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta: { target } }),
      { method: 'POST', originalUrl: '/api/v1/assets' },
      res,
      () => {},
    );
    return res;
  };

  const serial = envelope(['serial_number']);
  assertConverted({ status: serial.statusCode, body: serial.body }, {
    status: 409,
    code: 'UNIQUE_VIOLATION',
    key: 'duplicateFieldTaken',
    params: { fields: 'serial number' },
    message: 'This serial number is already taken by another record',
  });

  // Two columns are joined the way the message always did; the IMEI sentence only applies when IMEI comes first.
  const both = envelope(['serial_number', 'imei']);
  assert.equal(both.body.error.message, 'This serial number and IMEI is already taken by another record');
  assert.equal(both.body.error.key, 'duplicateFieldTaken', 'a joined sentence keeps the generic key');
});

/* ───────────────────────────── 3. assignments ───────────────────────────── */

test('assignments: a seat-name refusal, an unknown employee and a non-ACTIVE return are translatable', async () => {
  const w = await world();
  const callCenter = await newEmployee('seat cc', w.dept('Call Center').id);
  const phone = await newPhone('seat phone', { phone: { imei: digits(15) } });

  // 400 — a Call Center employee handed a phone without a seat name; the field carries its own key.
  const refused = await post('/assignments/phone', { employeeId: callCenter.id, phoneAssetId: phone.id, workIdentity: null }, 400);
  assertConverted(refused, {
    status: 400,
    code: 'BAD_REQUEST',
    key: 'seatNameRequired',
    params: { employee: `P15E ${RUN} seat cc` },
    message: `This employee is in the Call Center — a seat name is required (P15E ${RUN} seat cc)`,
  });
  assert.equal(refused.body.error.details[0].path, 'workIdentity.name');
  assert.equal(refused.body.error.details[0].key, 'seatNameRequired', 'the field repeats the envelope key');
  assert.deepEqual(refused.body.error.details[0].params, { employee: `P15E ${RUN} seat cc` });

  // …and the same employee with a seat name goes through, so the fixture is real.
  const ok = await post('/assignments/phone', { employeeId: callCenter.id, phoneAssetId: phone.id, workIdentity: { name: `p15e seat ${uid()}` } }, 201, made.assignments);
  assert.equal(ok.body.data.workIdentity.name.startsWith('p15e seat'), true);

  // 400 — a field that names a record that does not exist.
  const laptop = await newAsset('Laptops', 'seat laptop');
  assertConverted(await post('/assignments/generic', { type: 'LAPTOP', employeeId: UNKNOWN_ID, assetId: laptop.id, workIdentity: { name: 'x' } }, 400), {
    status: 400,
    code: 'BAD_REQUEST',
    key: 'fieldDoesNotExist',
    params: { field: 'employeeId' },
    message: 'employeeId does not exist',
  });

  // 409 — the return form of an already returned assignment ("already returned" in plain words).
  const returned = await post('/assignments/phone', {
    employeeId: (await newEmployee('returned emp', w.dept('Banko').id)).id,
    phoneAssetId: (await newPhone('returned phone', { phone: { imei: digits(15) } })).id,
  }, 201, made.assignments);
  assert.equal((await post(`/assignments/${returned.body.data.id}/return`, { returnCondition: 'GOOD' }, 200)).status, 200);
  assertConverted(await (await admin()).req('GET', `/assignments/${returned.body.data.id}/return-form`), {
    status: 409,
    code: 'CONFLICT',
    key: 'assignmentNotActive',
    params: { status: 'RETURNED' },
    message: 'Assignment is not ACTIVE (status: RETURNED) — only ACTIVE assignments can be returned',
  });
});

/* ───────────────────────────── 4. accounts ───────────────────────────── */

test('accounts: a backup e-mail in use and a WhatsApp number in use name the other assignment', async () => {
  const a = await admin();
  const w = await world();
  const emp = await newEmployee('accounts emp', w.dept('Banko').id);
  const email = `p15e-${RUN}-wa1@clinic.test`;
  const [p1, p2] = await Promise.all([newPhone('acct p1', { phone: { imei: digits(15) } }), newPhone('acct p2', { phone: { imei: digits(15) } })]);

  const first = await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: p1.id, wa1BackupEmail: email }, 201, made.assignments);
  const code = first.body.data.assignmentCode;

  // The duplicate is caught in another case — the envelope carries the address AS TYPED, the sentence as always.
  const dup = await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: p2.id, wa1BackupEmail: email.toUpperCase() }, 409);
  assertConverted(dup, {
    status: 409,
    code: 'CONFLICT',
    key: 'backupEmailInUse',
    params: { email: email.toUpperCase(), assignmentCode: code },
    message: `Backup email "${email.toUpperCase()}" is already used by assignment ${code}`,
  });
  assert.equal(dup.body.error.details[0].path, 'wa1BackupEmail');
  assert.equal(dup.body.error.details[0].key, 'backupEmailInUse');
  assert.equal(dup.body.error.details[0].assignmentCode, code, 'the Phase 10 field still rides along');

  // A WhatsApp account bound to a live handover: its number cannot be handed to a second one.
  const identifier = `p15e-${RUN}-wa@clinic.test`;
  await newAccount({ kind: 'WHATSAPP', identifier });
  const [p3, p4] = await Promise.all([newPhone('acct p3', { phone: { imei: digits(15) } }), newPhone('acct p4', { phone: { imei: digits(15) } })]);
  const bound = await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: p3.id, wa1PhoneNumber: identifier }, 201, made.assignments);
  assertConverted(await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: p4.id, wa2PhoneNumber: identifier }, 409), {
    status: 409,
    code: 'CONFLICT',
    key: 'whatsappAccountInUse',
    params: { identifier, assignmentCode: bound.body.data.assignmentCode },
    message: `WhatsApp account "${identifier}" is already in use by active assignment ${bound.body.data.assignmentCode}`,
  });

  // A plain account that is still bound to a live handover cannot be deleted.
  const bitrix = await newAccount({ kind: 'BITRIX', identifier: `p15e-${RUN}-bitrix` });
  const [p5] = await Promise.all([newPhone('acct p5', { phone: { imei: digits(15) } })]);
  await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: p5.id, bitrixAccountId: bitrix.id }, 201, made.assignments);
  assertConverted(await a.req('DELETE', `/accounts/${bitrix.id}`), {
    status: 409,
    code: 'CONFLICT',
    key: 'accountInUse',
    message: 'Account is in use by an active assignment',
  });
});

/* ───────────────────────────── 5. returns ───────────────────────────── */

test('returns: settling the same unreturned item twice is a translatable 409', async () => {
  const w = await world();
  const emp = await newEmployee('returns emp', w.dept('Banko').id);
  const [phone, adapter] = await Promise.all([
    newPhone('ret phone', { phone: { imei: digits(15) } }),
    newAsset('Charger Adapters', 'ret adapter'),
  ]);

  const handover = await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: phone.id, chargerAdapterAssetId: adapter.id }, 201, made.assignments);
  const id = handover.body.data.id;
  const code = handover.body.data.assignmentCode;

  // The adapter did not come back: it stays OPEN, owed by the employee.
  const back = await post(`/assignments/${id}/return`, { returnCondition: 'GOOD', return: { chargerAdapterAssetId: null } }, 200);
  assert.deepEqual(back.body.data.unreturnedItems.map((u) => u.kind), ['CHARGER_ADAPTER']);

  // Settling it once works…
  const once = await post(`/assignments/${id}/unreturned/resolve`, { assetId: adapter.id, resolution: 'RETURNED', condition: 'FAIR' }, 200);
  assert.equal(once.body.data.item.status, 'RESOLVED');

  // …and the second attempt names the item and the earlier decision.
  const label = adapter.code;
  assertConverted(await post(`/assignments/${id}/unreturned/resolve`, { assetId: adapter.id, resolution: 'LOST' }, 409), {
    status: 409,
    code: 'CONFLICT',
    key: 'unreturnedItemResolved',
    params: { label, assignmentCode: code, resolution: 'RETURNED' },
    message: `"${label}" of assignment ${code} was already resolved (RETURNED)`,
  });

  // The phone itself came back, so it is not an open item at all.
  assertConverted(await post(`/assignments/${id}/unreturned/resolve`, { assetId: phone.id, resolution: 'RETURNED' }, 409), {
    status: 409,
    code: 'CONFLICT',
    key: 'unreturnedItemNotOpen',
    params: { label: phone.code, assignmentCode: code },
    message: `"${phone.code}" is not an open unreturned item of assignment ${code}`,
  });
});

/* ───────────────────────────── 6. scanner ───────────────────────────── */

test('scan: "nothing matches" keeps its sentence and gains a key', async () => {
  const q = `p15e-nothing-${RUN}`;
  assertConverted(await (await admin()).req('GET', `/scan/resolve?q=${encodeURIComponent(q)}`), {
    status: 404,
    code: 'NOT_FOUND',
    key: 'scanNothingMatches',
    params: { query: q },
    message: `Nothing matches "${q}". Try the asset code (e.g. PHN-000005) or the assignment code (e.g. A-000001).`,
  });
});

/* ───────────────────────────── 7. label settings validation ───────────────────────────── */

test('label settings: an unknown custom column is translatable and nothing is saved', async () => {
  const a = await admin();
  const before = (await a.req('GET', '/settings/label')).body.data;
  const field = `p15e_${RUN}_not_a_column`;

  const body = {
    paper: { preset: '50x25', widthMm: 50, heightMm: 25, columns: 3, gapMm: 1, marginMm: 10 },
    qr: { sizeMm: 22, codeUnderQr: true },
    fields: { name: true, serialNumber: true, imei: true, customKeys: [field] },
  };
  const refused = await a.req('PUT', '/settings/label', { body });
  assertConverted(refused, {
    status: 400,
    code: 'VALIDATION_ERROR',
    key: 'labelCustomFieldUnknown',
    params: { field },
    message: `Unknown custom field: "${field}". Define the column on the Categories page first.`,
  });
  assert.equal(refused.body.error.details[0].path, 'fields.customKeys');
  assert.equal(refused.body.error.details[0].key, 'labelCustomFieldUnknown');

  // Two unknown columns use the plural key — a different sentence, a different key.
  const two = { ...body, fields: { ...body.fields, customKeys: [`${field}_a`, `${field}_b`] } };
  assertConverted(await a.req('PUT', '/settings/label', { body: two }), {
    status: 400,
    code: 'VALIDATION_ERROR',
    key: 'labelCustomFieldsUnknown',
    params: { fields: `"${field}_a", "${field}_b"` },
    message: `Unknown custom fields: "${field}_a", "${field}_b". Define the column on the Categories page first.`,
  });

  assert.deepEqual((await a.req('GET', '/settings/label')).body.data, before, 'a refused save writes nothing');
});

/* ───────────────────────────── 8. backup ───────────────────────────── */

test('backup: a file that is not a backup and a wrong passphrase are translatable', async () => {
  const a = await admin();

  assertConverted(await a.upload('/backup/preview', Buffer.from('this is not a backup'), { passphrase: 'x' }, 'backup.hvsbackup', 'application/octet-stream'), {
    status: 400,
    code: 'INVALID_BACKUP',
    key: 'backupNotHandovers',
    message: 'This is not a handovers backup file',
  });

  // A real envelope ("HVB1" | salt 16 | iv 12 | body | tag 16) with a passphrase that did not open it.
  const sealed = Buffer.concat([Buffer.from('HVB1', 'ascii'), Buffer.alloc(16, 1), Buffer.alloc(12, 2), Buffer.from('not the plaintext'), Buffer.alloc(16, 3)]);
  assertConverted(await a.upload('/backup/preview', sealed, { passphrase: 'wrong' }, 'backup.hvsbackup', 'application/octet-stream'), {
    status: 400,
    code: 'WRONG_PASSPHRASE',
    key: 'backupWrongPassphrase',
    message: 'Wrong passphrase — the file could not be decrypted',
  });
});

/* ───────────────────────────── 9. Excel import ───────────────────────────── */

test('import: a row error carries its own key/params and the sheet-level errors are translatable', async () => {
  const a = await admin();
  const w = await world();
  const categoryId = w.cat('Phones').id;

  // Two rows: one with a room but no name (required), one with an unknown room.
  const sheet = await makeWorkbook(['Name', 'Room'], [['', 'TR1'], [`P15E ${RUN} row`, 'NOWHERE']]);
  const preview = await a.upload('/import/preview', sheet, { type: 'assets', categoryId });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const [row2, row3] = preview.body.data.rows;
  assert.deepEqual(row2.errors[0].key, 'importNameRequired');
  assert.equal(row2.errors[0].message, 'Name is required');
  assert.deepEqual(row2.errors[0].params, {});
  assert.deepEqual(row3.errors[0].key, 'importRoomUnknown');
  assert.equal(row3.errors[0].message, 'Unknown room code "NOWHERE"');
  assert.deepEqual(row3.errors[0].params, { code: 'NOWHERE' });
  assert.equal(row3.errors[0].column, 'Room', 'the column label is untouched');

  // A required column that is missing altogether: the envelope holds the key, the field repeats it.
  const wrong = await makeWorkbook(['Room'], [['TR1']]);
  const missing = await a.upload('/import/preview', wrong, { type: 'assets', categoryId });
  assertConverted(missing, {
    status: 400,
    code: 'BAD_REQUEST',
    key: 'importMissingColumns',
    params: { columns: 'Name*' },
    message: 'Missing required column(s): Name*',
  });
  assert.equal(missing.body.error.details[0].key, 'importMissingColumns');
});

/* ───────────────────────────── 10. the fallback path ───────────────────────────── */

test('an unconverted error stays exactly as it was: no key, no params', async () => {
  const a = await admin();

  // An unknown route (notFoundHandler) and a zod validation failure are deliberately not converted.
  assertUnconverted(await a.req('GET', '/no-such-route'), {
    status: 404,
    code: 'NOT_FOUND',
    message: 'Route GET /api/v1/no-such-route not found',
  });
  assertUnconverted(await a.req('POST', '/assets', { body: { name: 'no category' } }), {
    status: 400,
    code: 'VALIDATION_ERROR',
    message: 'Request validation failed',
  });

  // `notFound('Photo')`-style errors that were never touched keep composing their sentence with no key.
  assertUnconverted(await a.req('GET', `/photos/${UNKNOWN_ID}/file`), {
    status: 404,
    code: 'NOT_FOUND',
    message: 'Photo not found',
  });
});

/* ───────────────────────────── the registry itself ───────────────────────────── */

test('the registry is the single source: keys are their own names, every text is a non-empty sentence', () => {
  const keys = Object.keys(ERROR_MESSAGES);
  assert.ok(keys.length >= 100, `the registry grew with the converted messages (${keys.length} keys)`);
  for (const [key, text] of Object.entries(ERROR_MESSAGES)) {
    assert.equal(ERROR_KEYS[key], key, `${key} is exported under its own name`);
    assert.equal(typeof text, 'string');
    assert.ok(text.length > 2, `${key} has a real default text`);
  }
  assert.equal(Object.isFrozen(ERROR_MESSAGES), true);
  assert.equal(Object.isFrozen(ERROR_KEYS), true);
  // A placeholder nobody filled is left visible (that is a bug, not a silent empty string).
  assert.equal(errorText('scanNothingMatches', { query: 'q' }).includes('{'), false);
  assert.equal(errorText('scanNothingMatches'), ERROR_MESSAGES.scanNothingMatches, 'without params the template is returned as-is');
  assert.throws(() => errorText('noSuchKey'), /Unknown error key/);
});
