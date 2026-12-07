'use strict';
/**
 * Phase 11 — card BE-Q (docs/PHASE_11_QR.md, section Q1): GET /scan/resolve.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL). Point it at your own server + scratch database, never at the
 * dev server behind :4000 — it creates assets, employees and assignments:
 *
 *   createdb p11_scan
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p11_scan?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3111 node src/server.js &
 *   BASE_URL=http://localhost:3111 node --test tests/phase11.scan.test.js
 *
 * Every fixture carries this run's tag (`P11 <RUN> …` / `p11-<RUN>`), so the file can run twice against the same
 * database. `after()` hands every assignment back and removes the fixtures.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase11.scan.test.js needs BASE_URL (your own server, e.g. http://localhost:3111)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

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

/* ───────────────────────────── fixtures + cleanup ───────────────────────────── */

const RUN = Date.now().toString(36);
const UNKNOWN_ID = '11111111-1111-4111-8111-111111111111'; // a well-formed uuid that exists nowhere
const made = { assignments: [], assets: [], employees: [] };

after(async () => {
  const a = await as('admin');
  for (const id of made.assignments) await a.req('POST', `/assignments/${id}/return`, { body: { returnCondition: 'GOOD' } }); // 409 once returned — fine
  for (const id of made.employees) await a.req('DELETE', `/employees/${id}`); // soft-deleted (LEFT) once it has history
  for (const id of made.assets) await a.req('DELETE', `/assets/${id}`);
});

/** POST as admin and require a status; a 201 body's id is remembered for the cleanup. */
async function post(path, body, expected = 201, bucket) {
  const a = await as('admin');
  const r = await a.req('POST', path, { body });
  assert.equal(r.status, expected, `POST ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  if (bucket && r.status === 201) bucket.push(r.body.data.id);
  return r.body.data;
}

let worldPromise;
/** Seeded lookups by name/code (loaded once): the categories, rooms and departments the fixtures need. */
function world() {
  worldPromise ??= (async () => {
    const a = await as('admin');
    const cats = (await a.req('GET', '/asset-categories?includeInactive=true')).body.flat;
    const rooms = (await a.req('GET', '/rooms')).body.data;
    const depts = (await a.req('GET', '/departments')).body.data;
    const pick = (rows, key, what) => (value) => { const r = rows.find((x) => x[key] === value); assert.ok(r, `seed ${what} ${value}`); return r; };
    return { cat: pick(cats, 'name', 'category'), room: pick(rooms, 'code', 'room'), dept: pick(depts, 'name', 'department') };
  })();
  return worldPromise;
}

let fixturesPromise;
/** One small world for every test: a phone in TR1 (IMEI + serial) handed to a TR1 employee with its own
 *  assignment, a laptop in TR2, and a second phone + assignment that live in TR2 (the team leader's "other room"). */
function fixtures() {
  fixturesPromise ??= (async () => {
    const w = await world();
    const newAsset = (label, extra) =>
      post('/assets', { name: `P11 ${RUN} ${label}`, condition: 'GOOD', ...extra }, 201, made.assets);
    const newEmployee = (label, roomId) =>
      post('/employees', { fullName: `P11 ${RUN} ${label}`, departmentTeamId: w.dept('Banko').id, roomId }, 201, made.employees);

    const imei = `35${String(Date.now()).slice(-12)}`; // 14 digits: the create schema takes 14-17
    const phone = await newAsset('phone', {
      categoryId: w.cat('Phones').id,
      serialNumber: `P11S-${RUN}`,
      roomId: w.room('TR1').id,
      phone: { imei },
    });
    const laptop = await newAsset('laptop', {
      categoryId: w.cat('Laptops').id,
      serialNumber: `P11L-${RUN}`,
      roomId: w.room('TR2').id,
    });
    const otherPhone = await newAsset('other phone', { categoryId: w.cat('Phones').id, roomId: w.room('TR2').id });

    const ownEmployee = await newEmployee('own', w.room('TR1').id);
    const otherEmployee = await newEmployee('other', w.room('TR2').id);
    const ownAssignment = await post('/assignments/phone', { employeeId: ownEmployee.id, phoneAssetId: phone.id }, 201, made.assignments);
    const otherAssignment = await post('/assignments/phone', { employeeId: otherEmployee.id, phoneAssetId: otherPhone.id }, 201, made.assignments);

    return { w, phone, laptop, otherPhone, imei, ownEmployee, otherEmployee, ownAssignment, otherAssignment };
  })();
  return fixturesPromise;
}

/** GET /scan/resolve?q= as `client` (admin by default). */
async function resolve(q, client) {
  const c = client ?? (await as('admin'));
  return c.req('GET', `/scan/resolve?q=${encodeURIComponent(q)}`);
}

const NOTHING = (q) => `Nothing matches "${q}". Try the asset code (e.g. PHN-000005) or the assignment code (e.g. A-000001).`;

function assertMiss(r, q) {
  assert.equal(r.status, 404, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'NOT_FOUND');
  assert.equal(r.body.error.message, NOTHING(q));
}

/* ───────────────────────────── Q1 — the resolution paths ───────────────────────────── */

test('Q1 asset token: HVS1:ASSET:<uuid> answers with the asset card (exact shape)', async () => {
  const f = await fixtures();
  const r = await resolve(`HVS1:ASSET:${f.phone.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.deepEqual(Object.keys(d).sort(), ['code', 'href', 'id', 'meta', 'status', 'subtitle', 'title', 'type']);
  assert.equal(d.type, 'ASSET');
  assert.equal(d.id, f.phone.id);
  assert.equal(d.code, f.phone.code);
  assert.equal(d.title, f.phone.name);
  assert.equal(d.subtitle, `${f.phone.code} · P11S-${RUN}`);
  assert.equal(d.status, 'ASSIGNED'); // the fixture handed it over
  assert.equal(d.href, `/assets/${f.phone.id}`);
  assert.deepEqual(d.meta, { condition: 'GOOD', category: 'Phones', room: 'TR1', holder: `P11 ${RUN} own` });
});

test('Q1 asset token: the prefix is case-insensitive and an upper-case uuid is accepted', async () => {
  const f = await fixtures();
  const r = await resolve(`hvs1:asset:${f.laptop.id.toUpperCase()}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.id, f.laptop.id);
  assert.equal(r.body.data.subtitle, `${f.laptop.code} · P11L-${RUN}`); // serial in the subtitle when present
  assert.equal(r.body.data.meta.room, 'TR2');
  assert.equal(r.body.data.meta.holder, null);
});

test('Q1 assignment token: HVS1:ASSIGN:<uuid> answers with the assignment card', async () => {
  const f = await fixtures();
  const r = await resolve(`HVS1:ASSIGN:${f.ownAssignment.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.equal(d.type, 'ASSIGNMENT');
  assert.equal(d.id, f.ownAssignment.id);
  assert.equal(d.code, f.ownAssignment.assignmentCode);
  assert.equal(d.title, f.ownAssignment.assignmentCode);
  assert.equal(d.subtitle, `P11 ${RUN} own · PHONE`);
  assert.equal(d.status, 'ACTIVE');
  assert.equal(d.href, `/assignments/${f.ownAssignment.id}`);
  assert.equal(d.meta.employee, `P11 ${RUN} own`);
  assert.equal(d.meta.department, 'Banko');
  assert.equal(d.meta.room, 'TR1');
  assert.ok(typeof d.meta.assignedAt === 'string', 'assignedAt is serialized');
  assert.equal(d.meta.returnedAt, null);
  assert.equal(d.meta.itemCount, f.ownAssignment.items.length);
  assert.deepEqual(d.meta.firstItems, f.ownAssignment.items.slice(0, 5).map((i) => i.asset.code));
  assert.ok(d.meta.firstItems.includes(f.phone.code));
});

test('Q1 URL wrap: a token anywhere in a https URL resolves — https://example.test/q?t=HVS1:ASSET:<uuid>', async () => {
  const f = await fixtures();
  const r = await resolve(`https://example.test/q?t=HVS1:ASSET:${f.phone.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.type, 'ASSET');
  assert.equal(r.body.data.id, f.phone.id);
});

test('Q1 URL wrap: a uuid in the last path segment resolves — https://example.test/assets/<uuid>', async () => {
  const f = await fixtures();
  const r = await resolve(`https://example.test/assets/${f.phone.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.id, f.phone.id);
});

test('Q1 bare uuid: an asset id first, then an assignment id', async () => {
  const f = await fixtures();
  const asset = await resolve(f.phone.id);
  assert.equal(asset.status, 200, JSON.stringify(asset.body));
  assert.equal(asset.body.data.type, 'ASSET');
  assert.equal(asset.body.data.id, f.phone.id);

  const assignment = await resolve(f.ownAssignment.id);
  assert.equal(assignment.status, 200, JSON.stringify(assignment.body));
  assert.equal(assignment.body.data.type, 'ASSIGNMENT');
  assert.equal(assignment.body.data.id, f.ownAssignment.id);
});

test('Q1 asset code: exact and case-insensitive (PHN-… typed lower-case)', async () => {
  const f = await fixtures();
  const exact = await resolve(f.phone.code);
  assert.equal(exact.status, 200, JSON.stringify(exact.body));
  assert.equal(exact.body.data.id, f.phone.id);

  const lower = await resolve(f.phone.code.toLowerCase());
  assert.equal(lower.status, 200, JSON.stringify(lower.body));
  assert.equal(lower.body.data.type, 'ASSET');
  assert.equal(lower.body.data.id, f.phone.id);
});

test('Q1 assignment code: exact and case-insensitive', async () => {
  const f = await fixtures();
  const exact = await resolve(f.ownAssignment.assignmentCode);
  assert.equal(exact.status, 200, JSON.stringify(exact.body));
  assert.equal(exact.body.data.type, 'ASSIGNMENT');
  assert.equal(exact.body.data.id, f.ownAssignment.id);

  const lower = await resolve(f.ownAssignment.assignmentCode.toLowerCase());
  assert.equal(lower.status, 200, JSON.stringify(lower.body));
  assert.equal(lower.body.data.id, f.ownAssignment.id);
});

test('Q1 IMEI and serial number resolve to their asset', async () => {
  const f = await fixtures();

  const byImei = await resolve(f.imei);
  assert.equal(byImei.status, 200, JSON.stringify(byImei.body));
  assert.equal(byImei.body.data.type, 'ASSET');
  assert.equal(byImei.body.data.id, f.phone.id);

  const bySerial = await resolve(`P11S-${RUN}`);
  assert.equal(bySerial.status, 200, JSON.stringify(bySerial.body));
  assert.equal(bySerial.body.data.id, f.phone.id);
});

test('Q1 unknown input: 404 with the exact helpful message — nothing is guessed', async () => {
  const q = `p11-${RUN}-nothing-here`;
  assertMiss(await resolve(q), q);

  const token = `HVS1:ASSET:${UNKNOWN_ID}`; // well-formed token, no such record: still one answer, never a fallback
  assertMiss(await resolve(token), token);

  const url = `https://example.test/nothing/${RUN}`;
  assertMiss(await resolve(url), url);

  const uuid = UNKNOWN_ID; // a uuid that exists in neither table
  assertMiss(await resolve(uuid), uuid);
});

test('Q1 RBAC: no session → 401, empty q → 400', async () => {
  const f = await fixtures();
  const anonymous = new Client();
  const unauthorized = await anonymous.req('GET', `/scan/resolve?q=${encodeURIComponent(`HVS1:ASSET:${f.phone.id}`)}`);
  assert.equal(unauthorized.status, 401, JSON.stringify(unauthorized.body));

  const a = await as('admin');
  const empty = await a.req('GET', '/scan/resolve?q=');
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.equal(empty.body.error.code, 'VALIDATION_ERROR');

  const missing = await a.req('GET', '/scan/resolve');
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
});

test('Q1 RBAC: a TEAM_LEADER resolves their own room and gets 404 — never 403 — for another room', async () => {
  const f = await fixtures();
  const tl = await as('tl.tr1'); // seeded TEAM_LEADER, room TR1

  const own = await resolve(`HVS1:ASSET:${f.phone.id}`, tl);
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.data.id, f.phone.id);

  // Another room's asset — by token, by code and by bare uuid: all indistinguishable from "does not exist".
  for (const q of [`HVS1:ASSET:${f.laptop.id}`, f.laptop.code, f.laptop.id, f.laptop.code.toLowerCase()]) assertMiss(await resolve(q, tl), q);

  // The other room's assignment is hidden by the same rule.
  for (const q of [`HVS1:ASSIGN:${f.otherAssignment.id}`, f.otherAssignment.assignmentCode, f.otherAssignment.id]) assertMiss(await resolve(q, tl), q);

  // And its phone via the asset code / IMEI.
  assertMiss(await resolve(f.otherPhone.code, tl), f.otherPhone.code);
});
