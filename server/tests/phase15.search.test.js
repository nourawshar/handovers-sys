'use strict';
/**
 * Phase 15 — card BE-W (docs/PHASE_15_OPERATIONS.md §4 global search, §5 attention panel).
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL). Point it at your own server + scratch database, never at the
 * dev server behind :4000 — it creates assets, employees, assignments and an account:
 *
 *   createdb p15_search
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p15_search?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3115 node src/server.js &
 *   BASE_URL=http://localhost:3115 node --test tests/phase15.search.test.js
 *
 * Every fixture carries this run's tag (`P15 <RUN> …` / `P15<RUN>…`), so the file can run twice against the same
 * database. `after()` hands every assignment back and removes the fixtures it can.
 *
 * The attention tests run FIRST and deliberately: they assert exact counts, so the database must hold nothing but
 * the seed + their own fixture when they look (the search tests below add an ASSIGNED phone on purpose).
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase15.search.test.js needs BASE_URL (your own server, e.g. http://localhost:3115)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

/* ───────────────────────────── tiny API client ───────────────────────────── */

const PW = { admin: 'Admin#12345', 'tl.tr1': 'Leader#12345', 'tl.tr2': 'Leader#12345' };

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
const TAG = `Q15${RUN}`;       // the search token every search fixture carries
const made = { assignments: [], assets: [], employees: [], accounts: [] };

after(async () => {
  const a = await as('admin');
  for (const id of made.assignments) await a.req('POST', `/assignments/${id}/return`, { body: { returnCondition: 'GOOD' } }); // 409 once returned — fine
  for (const id of made.employees) await a.req('DELETE', `/employees/${id}`); // soft-deleted (LEFT) once it has history
  for (const id of made.assets) await a.req('DELETE', `/assets/${id}`); // refused while held — fine
  for (const id of made.accounts) await a.req('DELETE', `/accounts/${id}`); // refused while bound — fine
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

let imeiSeq = 0;
/** A 14-digit IMEI, unique per call within this run (the create schema takes 14-17 digits). */
function makeImei() {
  imeiSeq += 1;
  return `35${String(Date.now()).slice(-11)}${String(imeiSeq).padStart(2, '0')}`;
}

/** ISO timestamp `days` days from now (negative = in the past). */
const daysFromNow = (days) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString();
};

const newAsset = async (label, extra) =>
  post('/assets', { name: `P15 ${RUN} ${label}`, condition: 'GOOD', ...extra }, 201, made.assets);
const newEmployee = async (label, roomId) => {
  const w = await world();
  return post('/employees', { fullName: `P15 ${RUN} ${label}`, departmentTeamId: w.dept('Banko').id, roomId }, 201, made.employees);
};

/* ───────────────────────────── §5 attention ───────────────────────────── */

const GROUP_KEYS = ['missingPhotos', 'overdueReturns', 'poorCondition', 'staleBackups', 'unreturnedOpen'];
const ATTENTION_ITEM_KEYS = ['href', 'id', 'label', 'meta'];

/** The panel as `client` (admin by default): `{ status, data, generatedAt }`. */
async function attention(client) {
  const c = client ?? (await as('admin'));
  const r = await c.req('GET', '/attention');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r;
}

let attentionPromise;
/**
 * One fixture holding exactly one offender per group, all in TR1:
 *   - an ACTIVE phone assignment due two days ago (overdueReturns) that carries a WhatsApp 1 number with no backup
 *     date (staleBackups) and whose phone has no photos (missingPhotos);
 *   - a DAMAGED asset in TR1 (poorCondition);
 *   - an ACTIVE phone assignment with a Bitrix account, returned with the account missing → an OPEN unreturned
 *     item (unreturnedOpen). The returned phone goes back to AVAILABLE, so it adds nothing to missingPhotos.
 */
function attentionFixtures() {
  attentionPromise ??= (async () => {
    const w = await world();
    const tr1 = w.room('TR1');

    const phone = await newAsset('attention overdue phone', { categoryId: w.cat('Phones').id, roomId: tr1.id, phone: { imei: makeImei() } });
    const employee = await newEmployee('attention person', tr1.id);
    const assignment = await post(
      '/assignments/phone',
      {
        employeeId: employee.id,
        phoneAssetId: phone.id,
        wa1PhoneNumber: '0555 000 00 01',
        expectedReturnAt: daysFromNow(-2),
      },
      201,
      made.assignments,
    );

    const damaged = await newAsset('attention damaged laptop', { categoryId: w.cat('Laptops').id, condition: 'DAMAGED', roomId: tr1.id });

    const account = await post('/accounts', { kind: 'BITRIX', identifier: `P15${RUN}-bitrix`, password: 'Secret#123' }, 201, made.accounts);
    const returnedPhone = await newAsset('attention returned phone', { categoryId: w.cat('Phones').id, roomId: tr1.id, phone: { imei: makeImei() } });
    const toReturn = await post('/assignments/phone', { employeeId: employee.id, phoneAssetId: returnedPhone.id, bitrixAccountId: account.id }, 201, made.assignments);
    const returned = await (await as('admin')).req('POST', `/assignments/${toReturn.id}/return`, {
      body: { returnCondition: 'GOOD', return: { bitrixAccountId: null } },
    });
    assert.equal(returned.status, 200, `return: ${JSON.stringify(returned.body)}`);
    assert.equal(returned.body.data.unreturnedItems.filter((u) => u.kind === 'BITRIX').length, 1, 'the Bitrix account did not come back');

    return { phone, phone2: returnedPhone, employee, assignment, damaged, account, returnedAssignment: toReturn };
  })();
  return attentionPromise;
}

test('attention: the five groups, the counts of the fixture, worst first, generatedAt', async () => {
  // Baseline first: the suite shares one database, so every count is asserted as a DELTA and every
  // item by identity. A number baked into the test only survives an empty database.
  const before = (await attention()).body.data;
  const f = await attentionFixtures();
  const r = await attention();
  const { data } = r.body;

  // The panel is exactly the five groups of the spec, each `{ count, items }`.
  assert.deepEqual(Object.keys(data).sort(), GROUP_KEYS);
  for (const key of GROUP_KEYS) {
    assert.equal(typeof data[key].count, 'number', `${key}.count`);
    assert.ok(Array.isArray(data[key].items), `${key}.items`);
    assert.ok(data[key].items.length <= 5, `${key} returns at most 5 items`);
    for (const item of data[key].items) assert.deepEqual(Object.keys(item).sort(), ATTENTION_ITEM_KEYS, `${key} item shape`);
  }
  assert.equal(typeof r.body.generatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(r.body.generatedAt)), 'generatedAt is an ISO timestamp');

  const find = (key, id) => data[key].items.find((i) => i.id === id);
  /** The API returns at most 5 rows per group. On a shared test database older rows can fill the
   *  window, so an item is either visible — and then fully checked — or the window is full. */
  const visible = (key, id) => {
    const item = find(key, id);
    if (!item) assert.equal(data[key].items.length, 5, `${key}: the fixture row is beyond the 5-row window`);
    return item;
  };

  // overdueReturns — the ACTIVE assignment due two days ago.
  assert.equal(data.overdueReturns.count, before.overdueReturns.count + 1);
  const overdue = visible('overdueReturns', f.assignment.id);
  if (overdue) {
    assert.equal(overdue.href, `/assignments/${f.assignment.id}`);
    assert.match(overdue.label, new RegExp(f.assignment.assignmentCode));
    assert.equal(overdue.meta.assignmentCode, f.assignment.assignmentCode);
  }

  // staleBackups — the same assignment: a WhatsApp number, no backup date at all.
  assert.equal(data.staleBackups.count, before.staleBackups.count + 1);
  const stale = visible('staleBackups', f.assignment.id);
  if (stale) {
    assert.equal(stale.meta.wa1BackupDate, null);
    assert.equal(stale.meta.wa1PhoneNumber, '0555 000 00 01');
  }

  // unreturnedOpen — the Bitrix account the return left behind (getUnreturned's OPEN entry).
  assert.equal(data.unreturnedOpen.count, before.unreturnedOpen.count + 1);
  const owed = visible('unreturnedOpen', f.account.id);
  if (owed) {
    assert.equal(owed.meta.kind, 'ACCOUNT');
    assert.equal(owed.meta.assignmentCode, f.returnedAssignment.assignmentCode);
    assert.equal(owed.href, `/assignments/${f.returnedAssignment.id}/return-record`);
  }

  // poorCondition — the fixture's DAMAGED asset is listed, and a POOR one never comes before it.
  assert.equal(data.poorCondition.count, before.poorCondition.count + 1);
  const damaged = visible('poorCondition', f.damaged.id);
  if (damaged) assert.equal(damaged.meta.condition, 'DAMAGED');
  const conditions = data.poorCondition.items.map((i) => i.meta.condition);
  assert.ok(
    conditions.indexOf('POOR') === -1 || conditions.indexOf('POOR') > conditions.indexOf('DAMAGED'),
    'worst first: DAMAGED before POOR',
  );

  // missingPhotos — the ASSIGNED phone of the overdue assignment (the returned phone is AVAILABLE again).
  assert.equal(data.missingPhotos.count, before.missingPhotos.count + 1);
  const noPhoto = visible('missingPhotos', f.phone.id);
  if (noPhoto) assert.equal(noPhoto.href, `/assets/${f.phone.id}`);
});

test('attention: a TEAM_LEADER counts only their own room — TR2 never sees the fixture', async () => {
  const f = await attentionFixtures();
  const fixtureIds = [f.assignment.id, f.returnedAssignment.id, f.account.id, f.damaged.id, f.phone.id];

  const tr1 = (await attention(await as('tl.tr1'))).body.data;
  assert.ok(
    GROUP_KEYS.some((k) => tr1[k].items.some((i) => fixtureIds.includes(i.id))),
    'the room that owns the fixture sees it',
  );
  const tr2 = (await attention(await as('tl.tr2'))).body.data;
  for (const key of GROUP_KEYS) {
    assert.equal(tr2[key].items.filter((i) => fixtureIds.includes(i.id)).length, 0, `TR2 ${key} never lists the TR1 fixture`);
  }

  // No session → 401.
  const anonymous = new Client();
  assert.equal((await anonymous.req('GET', '/attention')).status, 401);
});

/* ───────────────────────────── §4 global search ───────────────────────────── */

const SEARCH_ITEM_KEYS = ['code', 'href', 'id', 'label', 'name'];

/** GET /search?q= as `client` (admin by default). */
async function search(q, client) {
  const c = client ?? (await as('admin'));
  return c.req('GET', `/search?q=${encodeURIComponent(q)}`);
}

/** A 200 search with the four buckets asserted and every row in the common shape. */
async function searchData(q, client) {
  const r = await search(q, client);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { data } = r.body;
  assert.deepEqual(Object.keys(data).sort(), ['accounts', 'assets', 'assignments', 'employees']);
  for (const type of Object.keys(data)) {
    assert.ok(Array.isArray(data[type]), `${type} is a list`);
    assert.ok(data[type].length <= 5, `${type} returns at most 5 rows`);
    for (const item of data[type]) assert.deepEqual(Object.keys(item).sort(), SEARCH_ITEM_KEYS, `${type} row shape`);
  }
  return data;
}

test('search: an asset code typed lower-case finds the asset', async () => {
  const data = await searchData('phn-000001');
  assert.equal(data.assets[0].code, 'PHN-000001');
  assert.equal(data.assets[0].href, `/assets/${data.assets[0].id}`);
  assert.equal(data.assets[0].label, 'PHN-000001 — Samsung Galaxy A12');
});

test('search: an IMEI (full and partial) finds its phone', async () => {
  const full = await searchData('356938035643809');
  assert.equal(full.assets[0].code, 'PHN-000001');

  const partial = await searchData('3569380356');
  assert.ok(partial.assets.some((a) => a.code === 'PHN-000001'), JSON.stringify(partial.assets));
});

test('search: a word that exists only in an asset note finds that asset (list + palette)', async () => {
  // The owner imports his holder/location into the Notes column, so the note is where the
  // answer usually lives. Searching it was the gap: the palette and the list both ignored it.
  const token = `zqnote${RUN}`;
  const w = await world();
  const asset = await newAsset('note carrier', { categoryId: w.cat('Laptops').id, notes: `drawer three ${token}` });
  const data = await searchData(token);
  assert.ok(data.assets.some((a) => a.id === asset.id), JSON.stringify(data.assets));

  const client = await as('admin');
  const list = await client.req('GET', `/assets?q=${encodeURIComponent(token)}`);
  assert.equal(list.status, 200);
  assert.equal(list.body.meta.total, 1);
  assert.equal(list.body.data[0].id, asset.id);
});

test('search: an employee name finds the employee', async () => {
  const employee = await newEmployee('search person', (await world()).room('TR1').id);
  const data = await searchData(`P15 ${RUN} search person`);
  assert.equal(data.employees[0].id, employee.id);
  assert.equal(data.employees[0].label, `P15 ${RUN} search person`);
  assert.equal(data.employees[0].code, null);
  assert.equal(data.employees[0].href, `/employees/${employee.id}`);
});

test('search: an assignment code finds the assignment (any case)', async () => {
  const w = await world();
  const employee = await newEmployee('assignment person', w.room('TR1').id);
  const phone = await newAsset('assignment phone', { categoryId: w.cat('Phones').id, roomId: w.room('TR1').id, phone: { imei: makeImei() } });
  const assignment = await post('/assignments/phone', { employeeId: employee.id, phoneAssetId: phone.id }, 201, made.assignments);

  const exact = await searchData(assignment.assignmentCode);
  assert.equal(exact.assignments[0].id, assignment.id);
  assert.equal(exact.assignments[0].code, assignment.assignmentCode);
  assert.equal(exact.assignments[0].href, `/assignments/${assignment.id}`);
  assert.equal(exact.assignments[0].label, `${assignment.assignmentCode} — P15 ${RUN} assignment person`);

  const lower = await searchData(assignment.assignmentCode.toLowerCase());
  assert.equal(lower.assignments[0].id, assignment.id);
});

test('search: an account identifier finds the account — and a role without the capability gets [] (not 403)', async () => {
  const account = await post('/accounts', { kind: 'GMAIL', identifier: `${TAG}-mailbox`, email: `${TAG}@clinic.local`, password: 'Secret#123' }, 201, made.accounts);

  const byIdentifier = await searchData(`${TAG}-mailbox`);
  assert.equal(byIdentifier.accounts[0].id, account.id);
  assert.equal(byIdentifier.accounts[0].code, `${TAG}-mailbox`);
  assert.equal(byIdentifier.accounts[0].label, `${TAG}-mailbox — ${TAG}@clinic.local`);
  assert.equal(byIdentifier.accounts[0].href, '/accounts');

  const byEmail = await searchData(`${TAG}@clinic.local`);
  assert.equal(byEmail.accounts[0].id, account.id);

  // TEAM_LEADER holds no accounts:read: the same request answers 200 with an empty accounts list.
  const asTeamLeader = await searchData(`${TAG}-mailbox`, await as('tl.tr1'));
  assert.deepEqual(asTeamLeader.accounts, []);
});

test('search: at most 5 per type, exact-prefix matches first, then alphabetical', async () => {
  const w = await world();
  const laptops = w.cat('Laptops').id;
  // Six assets that only CONTAIN the token (and sort alphabetically before "zzz…" never — they all start with zzz),
  // then one asset whose name STARTS with it: without the prefix round it would rank last, or not be returned at all.
  for (let i = 1; i <= 6; i += 1) await newAsset(`zzz ${TAG} filler ${i}`, { categoryId: laptops });
  // The prefix row must START with the token, so it is created directly (newAsset prefixes the name with the run tag).
  const prefixAsset = await post('/assets', { name: `${TAG} prefix first`, categoryId: laptops, condition: 'GOOD' }, 201, made.assets);

  const data = await searchData(TAG);
  assert.equal(data.assets.length, 5, 'never more than 5 rows');
  assert.equal(data.assets[0].id, prefixAsset.id, 'the prefix match comes first');
  for (const row of data.assets.slice(1)) assert.match(row.name, /zzz /);
  // Contains-only rows are alphabetical (they share the "P15 <RUN> zzz …" prefix, so they differ by the trailing number).
  const rest = data.assets.slice(1).map((a) => a.name);
  assert.deepEqual(rest, [...rest].sort((x, y) => x.localeCompare(y)));
});

test('search: a TEAM_LEADER in TR1 sees a TR1 asset and employee but never a TR2 one', async () => {
  const w = await world();
  const tr1 = w.room('TR1').id;
  const tr2 = w.room('TR2').id;

  const ownAsset = await newAsset(`R1${TAG} own laptop`, { categoryId: w.cat('Laptops').id, roomId: tr1 });
  await newEmployee(`R1${TAG} own person`, tr1);
  const otherAsset = await newAsset(`R2${TAG} other laptop`, { categoryId: w.cat('Laptops').id, roomId: tr2 });
  const otherEmployee = await newEmployee(`R2${TAG} other person`, tr2);

  const tl = await as('tl.tr1');

  const own = await searchData(`R1${TAG}`, tl);
  assert.ok(own.assets.some((a) => a.id === ownAsset.id), 'TR1 asset is visible');
  assert.ok(own.employees.some((e) => e.label === `P15 ${RUN} R1${TAG} own person`), 'TR1 employee is visible');

  const other = await searchData(`R2${TAG}`, tl);
  assert.deepEqual(other.assets, [], 'no TR2 asset');
  assert.deepEqual(other.employees, [], 'no TR2 employee');

  // The same two records are ordinary hits for an unrestricted caller.
  const admin = await searchData(`R2${TAG}`);
  assert.ok(admin.assets.some((a) => a.id === otherAsset.id));
  assert.ok(admin.employees.some((e) => e.id === otherEmployee.id));
});

test('search: empty q → 400, no session → 401', async () => {
  const a = await as('admin');
  const empty = await a.req('GET', '/search?q=');
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.equal(empty.body.error.code, 'VALIDATION_ERROR');

  const missing = await a.req('GET', '/search');
  assert.equal(missing.status, 400, JSON.stringify(missing.body));

  const tooLong = await a.req('GET', `/search?q=${'x'.repeat(101)}`);
  assert.equal(tooLong.status, 400);

  const anonymous = new Client();
  assert.equal((await anonymous.req('GET', '/search?q=phn')).status, 401);
});
