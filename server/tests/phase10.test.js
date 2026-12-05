'use strict';
/**
 * Phase 10 — card BE-1 (docs/PHASE_10_BUGS.md): C9 no double-booking (WhatsApp backup e-mail), C5 the Call Center
 * seat-name rule, C3 the /employees pageSize cap and C1 the asset room / category check.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL). Point it at your own server + scratch database, never at the
 * dev server behind :4000 — it creates employees, accounts and assets:
 *
 *   createdb p10_db
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p10_db?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3101 node src/server.js &
 *   BASE_URL=http://localhost:3101 node --test tests/phase10.test.js
 *
 * Every fixture carries this run's tag (`p10-<RUN>-…` / `P10 <RUN> …`), so the file can run twice against the same
 * database and does not disturb the other suites. `after()` hands every assignment back so the fixtures stay free.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../src/services/assignment.service'); // unit-level: the C5 department-override branch

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase10.test.js needs BASE_URL (your own server, e.g. http://localhost:3101)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

/* ───────────────────────────── tiny API client ───────────────────────────── */

const PASSWORD = 'Admin#12345';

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

let session;
async function admin() {
  session ??= (async () => {
    const c = new Client();
    const r = await c.req('POST', '/auth/login', { body: { username: 'admin', password: PASSWORD } });
    assert.equal(r.status, 200, `login admin: ${JSON.stringify(r.body)}`);
    return c;
  })();
  return session;
}

/* ───────────────────────────── fixtures + cleanup ───────────────────────────── */

const RUN = Date.now().toString(36);
let seq = 0;
const uid = () => `${RUN}-${++seq}`;
const UNKNOWN_ID = '11111111-1111-4111-8111-111111111111'; // a well-formed uuid that exists nowhere
const made = { assignments: [], assets: [], employees: [], accounts: [] };

after(async () => {
  const a = await admin();
  for (const id of made.assignments) await a.req('POST', `/assignments/${id}/return`, { body: { returnCondition: 'GOOD' } }); // 409 once returned — fine
  for (const id of made.accounts) await a.req('DELETE', `/accounts/${id}`);
  for (const id of made.employees) await a.req('DELETE', `/employees/${id}`); // soft-deleted (LEFT) once it has history
  for (const id of made.assets) await a.req('DELETE', `/assets/${id}`);
});

let worldPromise;
/** Seeded lookups by name/code (loaded once): the categories, rooms and departments the fixtures need. */
function world() {
  worldPromise ??= (async () => {
    const a = await admin();
    const cats = (await a.req('GET', '/asset-categories?includeInactive=true')).body.flat;
    const rooms = (await a.req('GET', '/rooms')).body.data;
    const depts = (await a.req('GET', '/departments')).body.data;
    const pick = (rows, key, what) => (value) => { const r = rows.find((x) => x[key] === value); assert.ok(r, `seed ${what} ${value}`); return r; };
    return { cat: pick(cats, 'name', 'category'), room: pick(rooms, 'code', 'room'), dept: pick(depts, 'name', 'department') };
  })();
  return worldPromise;
}

/** POST and require a status; a 201 body's id is remembered for the cleanup. */
async function post(path, body, expected = 201, bucket) {
  const a = await admin();
  const r = await a.req('POST', path, { body });
  assert.equal(r.status, expected, `POST ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  if (bucket && r.status === 201) bucket.push(r.body.data.id);
  return r;
}

async function newEmployee(label, departmentTeamId) {
  const r = await post('/employees', { fullName: `P10 ${RUN} ${label}`, departmentTeamId }, 201, made.employees);
  return r.body.data;
}

async function newAsset(category, label, extra = {}) {
  const w = await world();
  const r = await post('/assets', { categoryId: w.cat(category).id, name: `P10 ${RUN} ${label}`, condition: 'GOOD', ...extra }, 201, made.assets);
  return r.body.data;
}

const newPhone = (label) => newAsset('Phones', label);

async function newAccount(fields) {
  const r = await post('/accounts', { password: 'P10Pass#12345', ...fields }, 201, made.accounts);
  return r.body.data;
}

/** A phone handover; 201 bodies are remembered for the cleanup. */
async function assignPhone(body) {
  return post('/assignments/phone', body, 201, made.assignments);
}

/** The single detail the conflict must carry — `{ path, message, assignmentCode }` (C9). */
function conflictDetail(res, path) {
  assert.equal(res.body.error.code, 'CONFLICT', JSON.stringify(res.body));
  assert.ok(Array.isArray(res.body.error.details), 'the 409 carries a details array');
  const detail = res.body.error.details.find((d) => d.path === path);
  assert.ok(detail, `details has an entry for ${path}: ${JSON.stringify(res.body.error.details)}`);
  assert.equal(typeof detail.message, 'string');
  assert.equal(typeof detail.assignmentCode, 'string');
  return detail;
}

/* ───────────────────────────── C9 — backup e-mail double-booking ───────────────────────────── */

test('C9: a WhatsApp backup e-mail cannot back two ACTIVE handovers — 409 names the other assignment, a free one passes', async () => {
  const w = await world();
  const emp = await newEmployee('c9 employee', w.dept('Banko').id);
  const email = `p10-${RUN}-wa1@clinic.test`;
  const [p1, p2, p3, p4] = await Promise.all([newPhone('c9 p1'), newPhone('c9 p2'), newPhone('c9 p3'), newPhone('c9 p4')]);

  // 1) The address is free → the handover goes through and stores it.
  const first = await assignPhone({ employeeId: emp.id, phoneAssetId: p1.id, wa1BackupEmail: email });
  assert.equal(first.body.data.phoneDetail.wa1BackupEmail, email);
  const code = first.body.data.assignmentCode;

  // 2) The same address (typed in another case) → 409 with the field + the assignment that uses it.
  const dup = await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: p2.id, wa1BackupEmail: email.toUpperCase() }, 409);
  const detail = conflictDetail(dup, 'wa1BackupEmail');
  assert.equal(detail.assignmentCode, code);
  assert.match(dup.body.error.message, /already used by assignment/);
  assert.ok(dup.body.error.message.includes(code), `the human message names ${code}: ${dup.body.error.message}`);

  // 3) The second slot is checked against the same pool: wa2 = the taken address → 409 on wa2BackupEmail.
  const dup2 = await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: p3.id, wa2BackupEmail: email }, 409);
  assert.equal(conflictDetail(dup2, 'wa2BackupEmail').assignmentCode, code);

  // 4) A different address is free.
  const other = await assignPhone({ employeeId: emp.id, phoneAssetId: p4.id, wa1BackupEmail: `p10-${RUN}-wa1b@clinic.test` });
  assert.equal(other.body.data.phoneDetail.wa1BackupEmail, `p10-${RUN}-wa1b@clinic.test`);

  // 5) Returning the assignment frees the address again (only ACTIVE handovers hold it).
  assert.equal((await post(`/assignments/${first.body.data.id}/return`, { returnCondition: 'GOOD' }, 200)).status, 200);
  const after = await assignPhone({ employeeId: emp.id, phoneAssetId: p1.id, wa1BackupEmail: email });
  assert.equal(after.body.data.phoneDetail.wa1BackupEmail, email);
});

test('C9: a backup e-mail that is the identifier of an ACTIVE WhatsApp account → 409 on the backup field', async () => {
  const w = await world();
  const emp = await newEmployee('c9 identifier', w.dept('Banko').id);
  const identifier = `p10-${RUN}-wa@clinic.test`;
  const account = await newAccount({ kind: 'WHATSAPP', identifier });
  assert.equal(account.kind, 'WHATSAPP');

  // Bind the account to a live handover: the WhatsApp number of the handover IS the account identifier.
  const [p1, p2] = await Promise.all([newPhone('c9 id p1'), newPhone('c9 id p2')]);
  const binding = await assignPhone({ employeeId: emp.id, phoneAssetId: p1.id, wa1PhoneNumber: identifier });
  const code = binding.body.data.assignmentCode;
  assert.equal(binding.body.data.phoneDetail.wa1PhoneNumber, identifier);

  // Using that login as somebody else's backup address would double-book the account.
  const dup = await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: p2.id, wa1BackupEmail: identifier }, 409);
  const detail = conflictDetail(dup, 'wa1BackupEmail');
  assert.equal(detail.assignmentCode, code);
  assert.match(detail.message, /identifier of a WhatsApp account/);
});

/* ───────────────────────────── C5 — the Call Center seat-name rule ───────────────────────────── */

test('C5: a Call Center employee needs a seat name; an employee of another department does not', async () => {
  const w = await world();
  const callCenter = await newEmployee('c5 cc', w.dept('Call Center').id);
  const banko = await newEmployee('c5 banko', w.dept('Banko').id);
  const [p1, p2, p3] = await Promise.all([newPhone('c5 p1'), newPhone('c5 p2'), newPhone('c5 p3')]);

  // The wizard says "no seat" explicitly (`workIdentity: null`): the Call Center employee is refused…
  const refused = await post('/assignments/phone', { employeeId: callCenter.id, phoneAssetId: p1.id, workIdentity: null }, 400);
  assert.match(refused.body.error.message, /Call Center — a seat name is required/);
  assert.equal(refused.body.error.details[0].path, 'workIdentity.name');

  // …and the same employee with a seat name goes through.
  const seat = { name: `p10 seat ${uid()}` };
  const ok = await assignPhone({ employeeId: callCenter.id, phoneAssetId: p1.id, workIdentity: seat });
  assert.equal(ok.body.data.workIdentity.name, seat.name);

  // A non-call-center employee needs no seat: `workIdentity: null` is accepted and no identity is created.
  const plain = await assignPhone({ employeeId: banko.id, phoneAssetId: p2.id, workIdentity: null });
  assert.equal(plain.body.data.workIdentity, null);

  // A request that says nothing at all keeps the pre-Phase-10 behaviour (the whole existing suite relies on it).
  const legacy = await assignPhone({ employeeId: callCenter.id, phoneAssetId: p3.id });
  assert.equal(legacy.body.data.workIdentity, null);

  // The same rule guards the generic wizard (both create endpoints share the helper).
  const laptop = await newAsset('Laptops', 'c5 laptop');
  const generic = await post('/assignments/generic', { type: 'LAPTOP', employeeId: callCenter.id, assetId: laptop.id, workIdentity: null }, 400);
  assert.match(generic.body.error.message, /seat name is required/);
  const genericOk = await post('/assignments/generic', { type: 'LAPTOP', employeeId: callCenter.id, assetId: laptop.id, workIdentity: { name: `p10 seat ${uid()}` } }, 201, made.assignments);
  assert.equal(genericOk.body.data.assignmentCode.startsWith('A-'), true);
});

test('C5: the department override decides — Call Center employee under a non-call-center department needs no seat', async () => {
  const w = await world();
  const callCenter = { id: 'employee-1' };
  const ccDept = w.dept('Call Center');
  const banko = w.dept('Banko');
  // A stub transaction: the rule only reads the employee and the overridden department.
  const tx = {
    employee: { findUnique: async () => ({ fullName: 'P10 Stub', departmentTeam: { id: ccDept.id, name: ccDept.name, type: ccDept.type } }) },
    departmentTeam: { findUnique: async ({ where }) => (where.id === banko.id ? { id: banko.id, name: banko.name, type: banko.type } : null) },
  };
  const noSeat = { employeeId: callCenter.id, workIdentity: null };

  // No override (or the employee's own department) → the seat is required.
  await assert.rejects(svc.assertSeatNameAvailable(noSeat, tx), /seat name is required/);
  await assert.rejects(svc.assertSeatNameAvailable({ ...noSeat, departmentTeamId: ccDept.id }, tx), /seat name is required/);
  // An explicit override to a non-call-center department lifts it; an unknown override is a 400 of its own.
  await svc.assertSeatNameAvailable({ ...noSeat, departmentTeamId: banko.id }, tx);
  await assert.rejects(svc.assertSeatNameAvailable({ ...noSeat, departmentTeamId: UNKNOWN_ID }, tx), /departmentTeamId does not exist/);
  // A request with a seat name never looks at the department.
  await svc.assertSeatNameAvailable({ employeeId: callCenter.id, workIdentity: { name: 'sofia' } }, null);
});

/* ───────────────────────────── C3 — /employees pageSize cap ───────────────────────────── */

test('C3: /employees accepts pageSize up to 500 and still refuses 501; the other lists keep their cap', async () => {
  const a = await admin();
  for (const size of [200, 500]) {
    const r = await a.req('GET', `/employees?pageSize=${size}`);
    assert.equal(r.status, 200, `GET /employees?pageSize=${size} → ${JSON.stringify(r.body)}`);
    assert.equal(r.body.meta.pageSize, size);
    assert.ok(Array.isArray(r.body.data));
  }
  const tooBig = await a.req('GET', '/employees?pageSize=501');
  assert.equal(tooBig.status, 400, JSON.stringify(tooBig.body));
  assert.equal(tooBig.body.error.code, 'VALIDATION_ERROR');
  assert.equal(tooBig.body.error.details.find((d) => d.path === 'pageSize')?.message, 'Too big: expected number to be <=500');

  // The cap is per route: the shared pagination still caps /assets at 100 (the UI never asks for more there).
  const assets = await a.req('GET', '/assets?pageSize=200');
  assert.equal(assets.status, 400, JSON.stringify(assets.body));
  assert.ok(assets.body.error.details.some((d) => d.path === 'pageSize'));
});

/* ───────────────────────────── C1 — the asset room check ───────────────────────────── */

test("C1: POST /assets rejects a fake room ('IT'), an unknown uuid ('Room not found') and creates with a real room", async () => {
  const w = await world();
  const a = await admin();
  const base = { categoryId: w.cat('Laptops').id, name: `P10 ${RUN} room`, condition: 'GOOD' };

  // The Phase 10 R1 payload: the fake `IT` option is a string, not a uuid → a field-level 400, never an FK error.
  const fake = await a.req('POST', '/assets', { body: { ...base, roomId: 'IT' } });
  assert.equal(fake.status, 400, JSON.stringify(fake.body));
  assert.equal(fake.body.error.code, 'VALIDATION_ERROR');
  assert.equal(fake.body.error.details.find((d) => d.path === 'roomId')?.message, 'Invalid UUID');

  // A well-formed but unknown uuid → the named 400.
  const unknown = await a.req('POST', '/assets', { body: { ...base, roomId: UNKNOWN_ID } });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
  assert.equal(unknown.body.error.message, 'Room not found');
  assert.deepEqual(unknown.body.error.details, [{ path: 'roomId', message: 'Room not found' }]);

  // An unknown category is named the same way (cheap, same surface).
  const badCat = await a.req('POST', '/assets', { body: { ...base, categoryId: UNKNOWN_ID } });
  assert.equal(badCat.status, 400, JSON.stringify(badCat.body));
  assert.equal(badCat.body.error.message, 'Category not found');
  assert.deepEqual(badCat.body.error.details, [{ path: 'categoryId', message: 'Category not found' }]);

  // The real room → 201, stored.
  const good = await post('/assets', { ...base, roomId: w.room('TR1').id }, 201, made.assets);
  assert.equal(good.body.data.room.code, 'TR1');
});

test('C1: PATCH /assets and a seat roomId also answer "Room not found"', async () => {
  const w = await world();
  const a = await admin();
  const asset = await newAsset('Laptops', 'patch room');

  const patched = await a.req('PATCH', `/assets/${asset.id}`, { body: { roomId: UNKNOWN_ID } });
  assert.equal(patched.status, 400, JSON.stringify(patched.body));
  assert.equal(patched.body.error.message, 'Room not found');
  assert.deepEqual(patched.body.error.details, [{ path: 'roomId', message: 'Room not found' }]);

  // A seat handed over in an unknown room: the on-the-fly WorkIdentity would have hit the foreign key.
  const emp = await newEmployee('c1 seat', w.dept('Banko').id);
  const phone = await newPhone('c1 seat phone');
  const seat = await post('/assignments/phone', { employeeId: emp.id, phoneAssetId: phone.id, workIdentity: { name: `p10 seat ${uid()}`, roomId: UNKNOWN_ID } }, 400);
  assert.equal(seat.body.error.message, 'Room not found');
  assert.deepEqual(seat.body.error.details, [{ path: 'roomId', message: 'Room not found' }]);
});
