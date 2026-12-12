'use strict';
/**
 * Phase 20 — card BE-20A (docs/PHASE_20_DASHBOARD.md §1): GET /dashboard/summary, the whole dashboard in one request.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL). Point it at your own server + scratch database, never at the
 * dev server behind :4000 — it creates assets, employees, assignments, an account and audit rows:
 *
 *   DATABASE_URL='postgresql://postgres:postgres@localhost:55432/p20a?schema=public' npx prisma migrate deploy
 *   DATABASE_URL='…same…' SEED_ADMIN_PASSWORD='Admin#12345' npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3220 node src/server.js &
 *   BASE_URL=http://localhost:3220 node --test tests/phase20.dashboard.test.js
 *
 * Every fixture carries this run's tag (`P20 <RUN> …` / `P20<RUN>…`), counts are asserted as DELTAS wherever older
 * rows could bury a fixture, and `after()` hands every assignment back and removes the fixtures it can — so the file
 * can run twice against the same database. The dashboard's own numbers are never baked into an assertion: every count
 * is compared with the list endpoint it summarises (meta.total), which is the contract the page relies on.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase20.dashboard.test.js needs BASE_URL (your own server, e.g. http://localhost:3220)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

/* ───────────────────────────── tiny API client ───────────────────────────── */

const PW = { admin: 'Admin#12345', 'tl.tr1': 'Leader#12345', 'tl.tr2': 'Leader#12345', 'mr.mahmoud': 'Mahmoud#12345' };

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

/** `GET /dashboard/summary` as `client` (admin by default); the body must answer 200.
 *  Every route in this API wraps its payload in `{ data }` — the dashboard does too, so the tests
 *  read `body.data` and the client can use the same unwrapping as everywhere else. */
async function summary(client) {
  const c = client ?? (await as('admin'));
  const r = await c.req('GET', '/dashboard/summary');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.data, 'the payload is wrapped in { data } like every other endpoint');
  return r.body.data;
}

/** `meta.total` of a paginated list — the number a dashboard counter must agree with. */
async function listTotal(client, path) {
  const r = await client.req('GET', path);
  assert.equal(r.status, 200, `GET ${path}: ${JSON.stringify(r.body)}`);
  assert.equal(typeof r.body.meta?.total, 'number', `GET ${path} carries meta.total`);
  return r.body.meta.total;
}

/* ───────────────────────────── fixtures + cleanup ───────────────────────────── */

const RUN = Date.now().toString(36);
const TAG = `P20${RUN}`;
const made = { assignments: [], assets: [], employees: [], accounts: [] };

after(async () => {
  const a = await as('admin');
  for (const id of made.assignments) await a.req('POST', `/assignments/${id}/return`, { body: { returnCondition: 'GOOD' } }); // 409 once returned — fine
  for (const id of made.employees) await a.req('DELETE', `/employees/${id}`); // soft-deleted (LEFT) once it has history
  for (const id of made.assets) await a.req('DELETE', `/assets/${id}`); // archives; refused while held — fine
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

const newAsset = (label, extra) => post('/assets', { name: `P20 ${RUN} ${label}`, condition: 'GOOD', ...extra }, 201, made.assets);
const newEmployee = async (label, roomId) => {
  const w = await world();
  return post('/employees', { fullName: `P20 ${RUN} ${label}`, departmentTeamId: w.dept('Banko').id, roomId }, 201, made.employees);
};
const newPhone = async (label) => {
  const w = await world();
  return newAsset(label, { categoryId: w.cat('Phones').id, phone: { imei: makeImei() } });
};

/* ───────────────────────────── the documented shape ───────────────────────────── */

const SUMMARY_KEYS = ['activity', 'asOf', 'attention', 'backups', 'byDepartment', 'byRoom', 'conditions', 'counts', 'health'];
const COUNT_KEYS = ['accounts', 'activeAssignments', 'assets', 'assigned', 'available', 'employees', 'phones'];
const GROUP_KEYS = ['missingPhotos', 'overdueReturns', 'poorCondition', 'staleBackups', 'unreturnedOpen'];
const ATTENTION_ITEM_KEYS = ['href', 'id', 'label', 'meta'];
const BACKUP_KEYS = ['rows', 'stale', 'total'];
const BACKUP_ROW_KEYS = ['assignmentCode', 'assignmentId', 'chatsArchived', 'chatsNormal', 'daysSince', 'employee', 'gbTotal', 'gbUsed', 'href', 'lastBackupAt', 'phoneNumber', 'room'];
const ROOM_KEYS = ['assets', 'assigned', 'code', 'employees', 'phones', 'roomId', 'teamType'];
const DEPARTMENT_KEYS = ['activeAssignments', 'departmentId', 'employees', 'name'];
const CONDITION_KEYS = ['condition', 'count'];
const HEALTH_KEYS = ['disposed', 'missingPhotos', 'poorDamaged', 'staleBackups'];
const ACTIVITY_KEYS = ['action', 'actor', 'at', 'entity', 'entityId', 'href', 'id', 'summary'];

/** Spec §1: the list each "see all" opens — the item hrefs must carry the same query keys. */
const SEE_ALL = {
  overdueReturns: '/assignments?status=ACTIVE&overdue=1',
  staleBackups: '/assignments?status=ACTIVE&waBackupStale=1',
  unreturnedOpen: '/assignments?status=RETURNED&unreturned=1',
  poorCondition: '/assets?conditionIn=POOR,DAMAGED',
  missingPhotos: '/assets?missingPhoto=1',
};

/** The API returns at most 5 rows per group. On a shared test database older rows can fill the window, so a
 *  fixture item is either visible — and then the caller checks it — or the window is full (which is asserted). */
function assertVisible(data, key, id, message) {
  const item = data.attention[key].items.find((i) => i.id === id);
  if (item) return item;
  assert.equal(data.attention[key].items.length, 5, `${message ?? key}: the fixture row is beyond the 5-row window`);
  return null;
}

/**
 * One fixture holding exactly one of each trouble the page promises, all in TR1:
 *   - an ACTIVE phone assignment due two days ago (overdueReturns) whose WhatsApp 1 backup is 30 days old
 *     (staleBackups), carrying GB/chats numbers the backup table prints, with no photo (missingPhotos);
 *   - a DAMAGED asset in TR1 (poorCondition);
 *   - an ACTIVE phone assignment with a Bitrix account, returned with the account missing → an OPEN unreturned
 *     item (unreturnedOpen). The returned phone goes back to AVAILABLE, so it adds nothing to missingPhotos.
 */
let storyPromise;
function story() {
  storyPromise ??= (async () => {
    const w = await world();
    const tr1 = w.room('TR1');

    const phone = await newAsset('story phone', { categoryId: w.cat('Phones').id, roomId: tr1.id, phone: { imei: makeImei() } });
    const employee = await newEmployee('story person', tr1.id);
    const assignment = await post(
      '/assignments/phone',
      {
        employeeId: employee.id,
        phoneAssetId: phone.id,
        wa1PhoneNumber: '0555 000 00 21',
        wa1BackupDate: daysFromNow(-30),
        wa1BackupUsedGB: 12,
        wa1BackupTotalGB: 15,
        wa1ChatNormalCount: 1200,
        wa1ChatArchivedCount: 340,
        expectedReturnAt: daysFromNow(-2),
      },
      201,
      made.assignments,
    );

    const damaged = await newAsset('story damaged laptop', { categoryId: w.cat('Laptops').id, condition: 'DAMAGED', roomId: tr1.id });

    const account = await post('/accounts', { kind: 'BITRIX', identifier: `${TAG}-bitrix`, password: 'Secret#123' }, 201, made.accounts);
    const returnedPhone = await newAsset('story returned phone', { categoryId: w.cat('Phones').id, roomId: tr1.id, phone: { imei: makeImei() } });
    const returnedAssignment = await post('/assignments/phone', { employeeId: employee.id, phoneAssetId: returnedPhone.id, bitrixAccountId: account.id }, 201, made.assignments);
    const returned = await (await as('admin')).req('POST', `/assignments/${returnedAssignment.id}/return`, {
      body: { returnCondition: 'GOOD', return: { bitrixAccountId: null } },
    });
    assert.equal(returned.status, 200, `return: ${JSON.stringify(returned.body)}`);
    assert.equal(returned.body.data.unreturnedItems.filter((u) => u.kind === 'BITRIX').length, 1, 'the Bitrix account did not come back');

    return { phone, returnedPhone, employee, assignment, damaged, account, returnedAssignment };
  })();
  return storyPromise;
}

/* ───────────────────────────── §1 the endpoint ───────────────────────────── */

test('summary: the documented shape — an ADMIN sees everything and every number agrees with the list endpoints', async () => {
  const f = await story();
  const w = await world();
  const a = await as('admin');
  const data = await summary(a);

  // ── the documented top-level keys ──
  assert.deepEqual(Object.keys(data).sort(), SUMMARY_KEYS);
  assert.equal(typeof data.asOf, 'string');
  assert.ok(!Number.isNaN(Date.parse(data.asOf)), 'asOf is an ISO timestamp');
  assert.deepEqual(Object.keys(data.counts).sort(), COUNT_KEYS);
  assert.deepEqual(Object.keys(data.attention).sort(), GROUP_KEYS);

  for (const key of GROUP_KEYS) {
    const group = data.attention[key];
    assert.deepEqual(Object.keys(group).sort(), ['count', 'items', 'seeAllHref'], `${key} group shape`);
    assert.equal(typeof group.count, 'number', `${key}.count`);
    assert.ok(Array.isArray(group.items), `${key}.items`);
    assert.ok(group.items.length <= 5, `${key} returns at most 5 items`);
    assert.equal(group.seeAllHref, SEE_ALL[key], `${key}.seeAllHref`);
    // Every item href carries the group's own filter, so a row keeps the list its card stands for (spec §1).
    const query = SEE_ALL[key].slice(SEE_ALL[key].indexOf('?') + 1);
    const base = key === 'poorCondition' || key === 'missingPhotos' ? '/assets/' : '/assignments/';
    for (const item of group.items) {
      assert.deepEqual(Object.keys(item).sort(), ATTENTION_ITEM_KEYS, `${key} item shape`);
      assert.ok(item.href.startsWith(base), `${key} item ${item.id} links to ${base}…`);
      assert.ok(item.href.includes(`?${query}`), `${key} item ${item.id} carries the filters (${item.href})`);
    }
  }

  // ── the counters: every one is the list endpoint's total ──
  assert.equal(data.counts.assets, await listTotal(a, '/assets?pageSize=1'));
  assert.equal(data.counts.available, await listTotal(a, '/assets?status=AVAILABLE&pageSize=1'));
  assert.equal(data.counts.assigned, await listTotal(a, '/assets?status=ASSIGNED&pageSize=1'));
  assert.equal(data.counts.employees, await listTotal(a, '/employees?pageSize=1'));
  assert.equal(data.counts.activeAssignments, await listTotal(a, '/assignments?status=ACTIVE&pageSize=1'));
  assert.equal(data.counts.phones, await listTotal(a, `/assets?categoryId=${w.cat('Phones').id}&pageSize=1`));
  assert.equal(data.counts.accounts, await listTotal(a, '/accounts?pageSize=1'));

  // ── conditions: every enum value, zero included, in enum order ──
  assert.deepEqual(data.conditions.map((c) => c.condition), ['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED']);
  for (const row of data.conditions) {
    assert.deepEqual(Object.keys(row).sort(), CONDITION_KEYS);
    assert.equal(row.count, await listTotal(a, `/assets?condition=${row.condition}&pageSize=1`), `condition ${row.condition}`);
  }
  assert.equal(data.conditions.reduce((sum, c) => sum + c.count, 0), data.counts.assets, 'the condition split adds up to the asset total');

  // ── byRoom: every room, zero counts included, each number the room-filtered list total ──
  const rooms = (await a.req('GET', '/rooms')).body.data;
  assert.deepEqual(data.byRoom.map((r) => r.code).sort(), rooms.map((r) => r.code).sort(), 'every room is listed');
  assert.ok(data.byRoom.some((r) => r.employees === 0 && r.assets === 0), 'a room with nothing in it is still a row');
  for (const row of data.byRoom) {
    assert.deepEqual(Object.keys(row).sort(), ROOM_KEYS, `room ${row.code} shape`);
    assert.equal(row.employees, await listTotal(a, `/employees?roomId=${row.roomId}&pageSize=1`), `room ${row.code} employees`);
    assert.equal(row.assets, await listTotal(a, `/assets?roomId=${row.roomId}&pageSize=1`), `room ${row.code} assets`);
    assert.equal(row.assigned, await listTotal(a, `/assets?roomId=${row.roomId}&status=ASSIGNED&pageSize=1`), `room ${row.code} assigned`);
    assert.equal(row.phones, await listTotal(a, `/assets?roomId=${row.roomId}&categoryId=${w.cat('Phones').id}&pageSize=1`), `room ${row.code} phones`);
  }

  // ── byDepartment: every department, zero counts included ──
  const departments = (await a.req('GET', '/departments')).body.data;
  assert.deepEqual(data.byDepartment.map((d) => d.departmentId).sort(), departments.map((d) => d.id).sort(), 'every department is listed');
  for (const row of data.byDepartment) {
    assert.deepEqual(Object.keys(row).sort(), DEPARTMENT_KEYS, `department ${row.name} shape`);
    assert.equal(row.employees, await listTotal(a, `/employees?departmentTeamId=${row.departmentId}&pageSize=1`), `department ${row.name} employees`);
    assert.equal(row.activeAssignments, await listTotal(a, `/assignments?departmentTeamId=${row.departmentId}&status=ACTIVE&pageSize=1`), `department ${row.name} active`);
  }

  // ── backups: the table shape, worst first, at most 20 rows ──
  assert.deepEqual(Object.keys(data.backups).sort(), BACKUP_KEYS);
  assert.ok(data.backups.rows.length <= 20, 'never more than 20 rows');
  assert.ok(data.backups.stale <= data.backups.total, 'stale is a subset of total');
  for (const row of data.backups.rows) assert.deepEqual(Object.keys(row).sort(), BACKUP_ROW_KEYS, 'backup row shape');
  const dates = data.backups.rows.map((r) => (r.lastBackupAt === null ? -Infinity : Date.parse(r.lastBackupAt)));
  assert.deepEqual(dates, [...dates].sort((x, y) => x - y), 'worst first: never backed up, then the oldest backup');

  const mine = data.backups.rows.find((r) => r.assignmentId === f.assignment.id);
  assert.ok(mine, 'the fixture backup is in the worst-first window');
  assert.equal(mine.employee, `P20 ${RUN} story person`);
  assert.equal(mine.room, 'TR1');
  assert.equal(mine.phoneNumber, '0555 000 00 21');
  assert.equal(mine.daysSince, 30, 'daysSince is whole days');
  assert.equal(mine.gbUsed, 12);
  assert.equal(mine.gbTotal, 15);
  assert.equal(mine.chatsNormal, 1200);
  assert.equal(mine.chatsArchived, 340);
  assert.equal(mine.href, `/assignments/${f.assignment.id}`);

  // ── health: the same facts the panel and the table report ──
  assert.deepEqual(Object.keys(data.health).sort(), HEALTH_KEYS);
  assert.equal(data.health.poorDamaged, data.attention.poorCondition.count);
  assert.equal(data.health.missingPhotos, data.attention.missingPhotos.count);
  assert.equal(data.health.staleBackups, data.backups.stale);
  assert.equal(data.health.staleBackups, data.attention.staleBackups.count);
  assert.equal(data.health.disposed, await listTotal(a, '/assets?status=DISPOSED&pageSize=1'));

  // ── activity: last 10 audit rows, newest first, with the actor's username ──
  assert.ok(Array.isArray(data.activity), 'activity is a list');
  assert.ok(data.activity.length <= 10, 'at most 10 rows');
  assert.ok(data.activity.length > 0, 'the fixtures wrote audit rows');
  for (const row of data.activity) assert.deepEqual(Object.keys(row).sort(), ACTIVITY_KEYS, 'activity row shape');
  const times = data.activity.map((r) => Date.parse(r.at));
  assert.deepEqual(times, [...times].sort((x, y) => y - x), 'newest first');
  assert.ok(data.activity.some((r) => typeof r.actor === 'string' && r.actor.length > 0), 'the actor username is carried');
  assert.ok(
    data.activity.some((r) => r.entityId === f.damaged.id || r.entityId === f.assignment.id || r.entityId === f.returnedAssignment.id),
    'the fixture audit rows are inside the window',
  );

  // ── the cards and the lists their "see all" opens count the same rows (the BE-20B filters, same rules) ──
  // `poorCondition` is deliberately NOT asserted: the card counts POOR/DAMAGED that are not written off (spec §1,
  // the /attention rule), while `conditionIn=POOR,DAMAGED` is a plain condition filter (spec §2) that also lists a
  // DISPOSED asset. The other four groups have one definition on both sides.
  assert.equal(data.attention.overdueReturns.count, await listTotal(a, '/assignments?status=ACTIVE&overdue=1&pageSize=1'), 'overdue card = overdue list');
  assert.equal(data.attention.staleBackups.count, await listTotal(a, '/assignments?status=ACTIVE&waBackupStale=1&pageSize=1'), 'stale card = stale list');
  assert.equal(data.attention.unreturnedOpen.count, await listTotal(a, '/assignments?status=RETURNED&unreturned=1&pageSize=1'), 'unreturned card = unreturned list');
  assert.equal(data.attention.missingPhotos.count, await listTotal(a, '/assets?missingPhoto=1&pageSize=1'), 'missing-photo card = missing-photo list');

  // ── the five fixtures are exactly what the cards promise ──
  assertVisible(data, 'overdueReturns', f.assignment.id, 'the overdue assignment is listed');
  assertVisible(data, 'staleBackups', f.assignment.id, 'the stale backup is listed');
  assertVisible(data, 'poorCondition', f.damaged.id, 'the DAMAGED asset is listed');
  assertVisible(data, 'missingPhotos', f.phone.id, 'the ASSIGNED asset without a photo is listed');
  assertVisible(data, 'unreturnedOpen', f.account.id, 'the account the return left behind is listed');
  assert.equal(data.attention.missingPhotos.items.find((i) => i.id === f.phone.id)?.href, `/assets/${f.phone.id}?missingPhoto=1`);
  assert.equal(data.attention.unreturnedOpen.items.find((i) => i.id === f.account.id)?.href, `/assignments/${f.returnedAssignment.id}/return-record?status=RETURNED&unreturned=1`);
});

test('summary: the whole JSON for a dashboard with at least one of everything', async () => {
  await story();
  const data = await summary(await as('admin'));
  // The DoD asks for the full payload of a seeded fixture — printed, so a reviewer can read the whole contract.
  console.log(`\n=== GET /api/v1/dashboard/summary (fixture P20 ${RUN}) ===\n${JSON.stringify(data, null, 2)}\n=== end of the dashboard payload ===`);

  assert.ok(data.attention.staleBackups.count >= 1, 'a stale backup exists');
  assert.ok(data.attention.overdueReturns.count >= 1, 'an overdue assignment exists');
  assert.ok(data.attention.poorCondition.count >= 1, 'a POOR/DAMAGED asset exists');
  assert.ok(data.attention.unreturnedOpen.count >= 1, 'an unreturned item exists');
  assert.ok(data.backups.total >= 1 && data.backups.stale >= 1, 'the backup table has a stale row');
});

/* ───────────────────────────── the room scopes ───────────────────────────── */

test('summary: a TEAM_LEADER sees only their own room — counts and rows agree', async () => {
  const f = await story();
  const w = await world();
  const tl = await as('tl.tr1');
  const tr1 = w.room('TR1');
  const data = await summary(tl);

  // Rooms: exactly the leader's own room (zero counts included, one row).
  assert.equal(data.byRoom.length, 1, 'a team leader is scoped to one room');
  assert.equal(data.byRoom[0].roomId, tr1.id);
  assert.equal(data.byRoom[0].code, 'TR1');

  // The counters, the room row and the list endpoints all tell the same story for this user.
  assert.equal(data.counts.employees, await listTotal(tl, '/employees?pageSize=1'));
  assert.equal(data.counts.employees, data.byRoom[0].employees);
  assert.equal(data.counts.assets, await listTotal(tl, '/assets?pageSize=1'));
  assert.equal(data.counts.assets, data.byRoom[0].assets);
  assert.equal(data.counts.assigned, await listTotal(tl, '/assets?status=ASSIGNED&pageSize=1'));
  assert.equal(data.counts.assigned, data.byRoom[0].assigned);
  assert.equal(data.counts.phones, await listTotal(tl, `/assets?categoryId=${w.cat('Phones').id}&pageSize=1`));
  assert.equal(data.counts.phones, data.byRoom[0].phones);
  assert.equal(data.counts.activeAssignments, await listTotal(tl, '/assignments?status=ACTIVE&pageSize=1'));
  assert.equal(data.counts.accounts, 0, 'credentials are not room-scoped');
  assert.equal(data.conditions.reduce((sum, c) => sum + c.count, 0), data.counts.assets, 'the condition split covers the same scope');
  for (const row of data.byRoom) assert.equal(row.roomId, tr1.id, 'no other room leaks into a scoped dashboard');

  // Departments: only the ones this room's employees belong to.
  for (const row of data.byDepartment) {
    assert.equal(row.employees, await listTotal(tl, `/employees?departmentTeamId=${row.departmentId}&pageSize=1`), `department ${row.name}`);
  }

  // The TR1 fixture is visible — every row of the fixture is in this room.
  const ids = [f.assignment.id, f.returnedAssignment.id, f.damaged.id, f.phone.id];
  assertVisible(data, 'overdueReturns', f.assignment.id, 'the room that owns the fixture sees it');
  assert.ok(data.backups.rows.some((r) => r.assignmentId === f.assignment.id), 'and its backup row');

  // Activity is scoped too: the fixtures are the newest audit rows, and every row is about an entity this leader
  // may open (a row about another room's asset / assignment / employee is not theirs to see).
  assert.ok(data.activity.length > 0, 'the room activity is not empty');
  for (const row of data.activity) {
    if (row.entity === 'Asset') assert.equal((await tl.req('GET', `/assets/${row.entityId}`)).status, 200, `activity ${row.action} asset ${row.summary}`);
    if (row.entity === 'Assignment') assert.equal((await tl.req('GET', `/assignments/${row.entityId}`)).status, 200, `activity ${row.action} assignment ${row.summary}`);
    if (row.entity === 'Employee') assert.equal((await tl.req('GET', `/employees/${row.entityId}`)).status, 200, `activity ${row.action} employee ${row.summary}`);
  }

  // …and a leader of another room never sees it.
  const other = await summary(await as('tl.tr2'));
  assert.equal(other.byRoom.length, 1);
  assert.equal(other.byRoom[0].code, 'TR2');
  for (const key of GROUP_KEYS) {
    assert.equal(other.attention[key].items.filter((i) => ids.includes(i.id)).length, 0, `TR2 ${key} never lists a TR1 fixture`);
  }
  assert.equal(other.backups.rows.filter((r) => ids.includes(r.assignmentId)).length, 0, 'TR2 never lists a TR1 backup row');
  assert.ok(other.counts.assets < data.counts.assets, 'the other room sees less than TR1');
  assert.ok(other.counts.employees < data.counts.employees, 'and fewer people');
});

test('summary: a CALL_CENTER_MANAGER sees every call-center room', async () => {
  const f = await story();
  const ccm = await as('mr.mahmoud');
  const data = await summary(ccm);

  // The room list is EVERY call-center room, not only the ones with data.
  const allRooms = (await (await as('admin')).req('GET', '/rooms')).body.data;
  const callCenter = allRooms.filter((r) => r.teamType === 'CALLCENTER').map((r) => r.code).sort();
  assert.deepEqual(data.byRoom.map((r) => r.code), callCenter, 'every call-center room is a row');
  assert.ok(callCenter.length > 1, 'the seed holds more than one call-center room');
  assert.ok(data.byRoom.some((r) => r.employees === 0 && r.assets === 0), 'an empty call-center room is still listed');

  // Its counters are that scope's list totals …
  assert.equal(data.counts.employees, await listTotal(ccm, '/employees?pageSize=1'));
  assert.equal(data.counts.assets, await listTotal(ccm, '/assets?pageSize=1'));
  assert.equal(data.counts.activeAssignments, await listTotal(ccm, '/assignments?status=ACTIVE&pageSize=1'));
  assert.equal(data.counts.accounts, 0, 'credentials are not room-scoped');
  // … and the room rows add up to them (every room here is a call-center room and the fixtures sit in one).
  assert.equal(data.byRoom.reduce((sum, r) => sum + r.assets, 0), data.counts.assets);
  assert.equal(data.byRoom.reduce((sum, r) => sum + r.employees, 0), data.counts.employees);
  for (const row of data.byRoom) {
    assert.equal(row.assets, await listTotal(ccm, `/assets?roomId=${row.roomId}&pageSize=1`), `room ${row.code} assets`);
    assert.equal(row.employees, await listTotal(ccm, `/employees?roomId=${row.roomId}&pageSize=1`), `room ${row.code} employees`);
  }

  // The TR1 fixture is a call-center room's trouble: the manager sees it.
  assertVisible(data, 'overdueReturns', f.assignment.id, 'the overdue fixture is visible');
  assertVisible(data, 'poorCondition', f.damaged.id, 'the damaged fixture is visible');
  assert.ok(data.backups.rows.some((r) => r.assignmentId === f.assignment.id));
});

/* ───────────────────────────── the two boundaries ───────────────────────────── */

test('summary: the 7-day backup boundary — exactly 7 days is not stale, 8 is', async () => {
  const a = await as('admin');
  const w = await world();
  const tr1 = w.room('TR1');
  const before = await summary(a);

  const employee = await newEmployee('boundary backups', tr1.id);
  const phone7 = await newAsset('backup 7 days', { categoryId: w.cat('Phones').id, roomId: tr1.id, phone: { imei: makeImei() } });
  const sevenDaysAgo = daysFromNow(-7);
  const asg7 = await post('/assignments/phone', {
    employeeId: employee.id, phoneAssetId: phone7.id, wa1PhoneNumber: '0555 000 00 31', wa1BackupDate: sevenDaysAgo,
  }, 201, made.assignments);

  const mid = await summary(a);
  assert.equal(mid.backups.total, before.backups.total + 1, 'the new phone is in the table');
  assert.equal(mid.backups.stale, before.backups.stale, 'a backup dated exactly 7 days ago is still inside the window');
  assert.equal(mid.attention.staleBackups.count, mid.backups.stale, 'the card and the table count the same rows');
  const row7 = mid.backups.rows.find((r) => r.assignmentId === asg7.id);
  if (!row7) assert.equal(mid.backups.rows.length, 20, 'the 7-day row is beyond the 20-row window');
  else {
    assert.equal(row7.daysSince, 7, 'seven whole days');
    assert.equal(row7.lastBackupAt, sevenDaysAgo);
  }

  const phone8 = await newAsset('backup 8 days', { categoryId: w.cat('Phones').id, roomId: tr1.id, phone: { imei: makeImei() } });
  const eightDaysAgo = daysFromNow(-8);
  const asg8 = await post('/assignments/phone', {
    employeeId: employee.id, phoneAssetId: phone8.id, wa1PhoneNumber: '0555 000 00 32', wa1BackupDate: eightDaysAgo,
  }, 201, made.assignments);

  const later = await summary(a);
  assert.equal(later.backups.total, before.backups.total + 2);
  assert.equal(later.backups.stale, before.backups.stale + 1, 'a backup dated 8 days ago is stale');
  assert.equal(later.attention.staleBackups.count, before.attention.staleBackups.count + 1, 'and the card agrees');
  const row8 = later.backups.rows.find((r) => r.assignmentId === asg8.id);
  assert.ok(row8, 'the 8-day backup is in the worst-first window');
  assert.equal(row8.daysSince, 8, 'eight whole days');
  assert.ok(later.attention.staleBackups.items.some((i) => i.id === asg8.id), 'the stale card lists it');
  assert.ok(!later.attention.staleBackups.items.some((i) => i.id === asg7.id), 'the 7-day backup is not on the stale card');
});

test('summary: the overdue boundary — yesterday is overdue, today is not', async () => {
  const a = await as('admin');
  const w = await world();
  const tr1 = w.room('TR1');
  const before = await summary(a);
  const employee = await newEmployee('boundary returns', tr1.id);

  // Due today (noon), i.e. the expected day has not passed.
  const todayNoon = new Date();
  todayNoon.setHours(12, 0, 0, 0);
  const phoneToday = await newAsset('due today', { categoryId: w.cat('Phones').id, roomId: tr1.id, phone: { imei: makeImei() } });
  const dueToday = await post('/assignments/phone', {
    employeeId: employee.id, phoneAssetId: phoneToday.id, expectedReturnAt: todayNoon.toISOString(),
  }, 201, made.assignments);
  const mid = await summary(a);
  assert.equal(mid.attention.overdueReturns.count, before.attention.overdueReturns.count, 'a return due today is not overdue');
  assert.ok(!mid.attention.overdueReturns.items.some((i) => i.id === dueToday.id), 'and it is not on the overdue card');
  assert.equal(mid.counts.activeAssignments, before.counts.activeAssignments + 1, 'it is an ACTIVE assignment though');

  // Due yesterday, i.e. the expected day has passed.
  const phoneYesterday = await newAsset('due yesterday', { categoryId: w.cat('Phones').id, roomId: tr1.id, phone: { imei: makeImei() } });
  const dueYesterday = await post('/assignments/phone', {
    employeeId: employee.id, phoneAssetId: phoneYesterday.id, expectedReturnAt: daysFromNow(-1),
  }, 201, made.assignments);
  const later = await summary(a);
  assert.equal(later.attention.overdueReturns.count, before.attention.overdueReturns.count + 1, 'a return due yesterday is overdue');
  assertVisible(later, 'overdueReturns', dueYesterday.id, 'and it is on the overdue card');
  assert.ok(!later.attention.overdueReturns.items.some((i) => i.id === dueToday.id), 'today is still not overdue');
});

/* ───────────────────────────── auth ───────────────────────────── */

test('summary: no session → 401', async () => {
  const anonymous = new Client();
  const r = await anonymous.req('GET', '/dashboard/summary');
  assert.equal(r.status, 401, JSON.stringify(r.body));
});
