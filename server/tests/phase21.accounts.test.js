'use strict';
/**
 * Phase 21 — card BE-21A (docs/PHASE_21_ACCOUNTS.md §1).
 *
 *   GET  /accounts                    row gains currentAssignment.employee{id,fullName} + currentAssignment.assignedAt
 *                                     filters: employeeId · roomId · subcategory (case-insensitive exact) ·
 *                                              assigned=free|assigned (alias of `inUse`, which stays)
 *   POST /accounts/bulk/active  { ids, isActive }
 *   POST /accounts/bulk/backup  { ids, isWhatsAppBackup }     (non-GMAIL kinds → skipped "not an email account")
 *   POST /accounts/bulk/delete  { ids }                       (assigned / handover history → skipped, never cascaded)
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) on a throw-away, freshly seeded database — never the shared dev
 * server behind :4000 (refused). DATABASE_URL must name the SAME scratch database the server runs on: it seeds the
 * fixture through the API, reads the room/employee ids back through Prisma and cleans up after itself.
 *
 *   createdb p21a
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p21a?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3141 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3141 node --test tests/phase21.accounts.test.js
 *
 * Isolation: every account this suite creates is identified `p21a-<RUN>-…` and every list is read through `q=<RUN>`,
 * so the totals below are the fixture's own. The tests share that one fixture and therefore run IN FILE ORDER — the
 * filter totals are asserted before the bulk tests start flipping flags and deleting rows.
 * Needs the standard seed (logins admin / manager / tl.tr1, the employees Sofia Petrova (TR1), Elif Demir (TR2) and
 * Ayse Celik (Banko, no room), and the Phones category).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase21.accounts.test.js needs BASE_URL (your own server, e.g. http://localhost:3141)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase21.accounts.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client (same shape as phase20.filters.test.js) ───────────────────────────── */

const PW = { admin: 'Admin#12345', manager: 'Manager#12345', 'tl.tr1': 'Leader#12345' };
const MASK = '••••••••';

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
    return { status: res.status, body: json };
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

/** GET a list, assert 200, hand back the whole body (data + meta). */
async function list(client, path) {
  const r = await client.req('GET', path);
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
  return r.body;
}

const ids = (rows) => rows.map((r) => r.id);
const sorted = (values) => [...values].sort();
const enc = encodeURIComponent;

/* ───────────────────────────── fixture ───────────────────────────── */

const RUN = Date.now().toString(36);
const ID_PREFIX = `p21a-${RUN}-`; // every account this suite creates — `q=<RUN>` isolates them from the seed
const NAME_PREFIX = 'P21A '; // every asset (phone) this suite creates
const TAG = `${NAME_PREFIX}${RUN}`;
const SUB = `${TAG} Backup`; // the subcategory most fixture accounts carry (the case-insensitive probe)
const SUB_CRM = `${TAG} CRM`;
const ident = (label) => `${ID_PREFIX}${label}`;

let seq = 0;
const imei = () => `35${String(Date.now()).slice(-9)}${String(seq++).padStart(4, '0')}`; // 15 digits, unique per fixture

const fx = { accounts: {}, assignments: {}, codes: {}, employees: {}, rooms: {}, category: null };

/** POST /accounts as the admin; the label is the fixture's handle on the row. */
async function createAccount(admin, label, extra = {}) {
  const r = await admin.req('POST', '/accounts', {
    body: { kind: 'GMAIL', identifier: ident(label), email: `${ident(label)}@p21a.local`, subcategory: SUB, password: 'P21a-Pass-1!', ...extra },
  });
  assert.equal(r.status, 201, `create the "${label}" account: ${JSON.stringify(r.body)}`);
  fx.accounts[label] = r.body.data.id;
  return r.body.data;
}

/** A phone asset for the handover that will hold an account. */
async function createPhone(admin, label) {
  const r = await admin.req('POST', '/assets', {
    body: { categoryId: fx.category, name: `${TAG} ${label} phone`, condition: 'GOOD', phone: { imei: imei() } },
  });
  assert.equal(r.status, 201, `create the "${label}" phone: ${JSON.stringify(r.body)}`);
  return r.body.data.id;
}

/** A phone handover; passing `bitrixAccountId` binds that account to it (Account.currentAssignmentId). */
async function holdAccount(admin, label, { employeeId, accountId }) {
  const phoneAssetId = await createPhone(admin, label);
  const r = await admin.req('POST', '/assignments/phone', { body: { employeeId, phoneAssetId, bitrixAccountId: accountId } });
  assert.equal(r.status, 201, `hand over the "${label}" phone: ${JSON.stringify(r.body)}`);
  fx.assignments[label] = r.body.data.id;
  fx.codes[label] = r.body.data.assignmentCode;
  return r.body.data;
}

/** Delete everything this suite owns (also re-runnable after a crashed run). */
async function cleanup() {
  const accounts = await prisma.account.findMany({ where: { identifier: { startsWith: ID_PREFIX } }, select: { id: true } });
  const accountIds = accounts.map((a) => a.id);
  const assignmentIds = Object.values(fx.assignments);
  if (assignmentIds.length) {
    await prisma.account.updateMany({ where: { currentAssignmentId: { in: assignmentIds } }, data: { currentAssignmentId: null } });
    // RESTRICT on the timeline entry's asset / assignment: empty the history before the rows it belongs to.
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: assignmentIds } } });
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: assignmentIds } } }); // comparison fields cascade
    await prisma.assignment.deleteMany({ where: { id: { in: assignmentIds } } }); // items + phone details cascade
  }
  if (accountIds.length) {
    await prisma.photo.deleteMany({ where: { accountId: { in: accountIds } } });
    await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
  }
  const assets = await prisma.asset.findMany({ where: { name: { startsWith: NAME_PREFIX } }, select: { id: true } });
  if (assets.length) await prisma.asset.deleteMany({ where: { id: { in: assets.map((a) => a.id) } } });
}

before(async () => {
  await cleanup();

  const [sofia, elif, ayse] = await Promise.all([
    prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } }), // Call Center, room TR1
    prisma.employee.findFirst({ where: { fullName: 'Elif Demir' } }), // Call Center, room TR2
    prisma.employee.findFirst({ where: { fullName: 'Ayse Celik' } }), // Banko, no room
  ]);
  assert.ok(sofia && elif && ayse, 'the seed is loaded (Sofia / Elif / Ayse)');
  const [tr1, tr2] = await Promise.all([prisma.room.findUnique({ where: { code: 'TR1' } }), prisma.room.findUnique({ where: { code: 'TR2' } })]);
  assert.ok(tr1 && tr2, 'the seed has the TR1 / TR2 rooms');
  const phones = await prisma.assetCategory.findFirst({ where: { name: 'Phones' } });
  assert.ok(phones, 'the seed has the Phones category');

  fx.employees = { sofia: sofia.id, elif: elif.id, ayse: ayse.id };
  fx.rooms = { TR1: tr1.id, TR2: tr2.id };
  fx.category = phones.id;

  const admin = await as('admin');

  // Free accounts: one email login, one WhatsApp login (only a GMAIL row may be a WhatsApp backup) …
  await createAccount(admin, 'free-gmail');
  await createAccount(admin, 'free-wa', { kind: 'WHATSAPP', email: null, subcategory: 'WhatsApp Business' });
  // … two GMAIL rows the bulk-active tests flip …
  await createAccount(admin, 'bulk-a');
  await createAccount(admin, 'bulk-b');
  await createAccount(admin, 'bulk-c');
  // … one clean row for the bulk-delete happy path …
  await createAccount(admin, 'clean-gmail');
  // … and two Bitrix logins, each held by an ACTIVE phone handover (one per room).
  await createAccount(admin, 'sofia-bitrix', { kind: 'BITRIX', subcategory: SUB_CRM });
  await createAccount(admin, 'elif-bitrix', { kind: 'BITRIX', subcategory: SUB_CRM });
  await holdAccount(admin, 'sofia', { employeeId: fx.employees.sofia, accountId: fx.accounts['sofia-bitrix'] });
  await holdAccount(admin, 'elif', { employeeId: fx.employees.elif, accountId: fx.accounts['elif-bitrix'] });

  // A third Bitrix login that came back with a returned handover: no holder any more, but handover history remains.
  await createAccount(admin, 'history-bitrix', { kind: 'BITRIX', subcategory: SUB_CRM });
  await holdAccount(admin, 'history', { employeeId: fx.employees.sofia, accountId: fx.accounts['history-bitrix'] });
  const ret = await admin.req('POST', `/assignments/${fx.assignments.history}/return`, { body: { returnCondition: 'GOOD' } });
  assert.equal(ret.status, 200, `return the "history" phone: ${JSON.stringify(ret.body)}`);
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── row shape ───────────────────────────── */

test('GET /accounts — a row names the employee and the day of the handover, and still carries no password material', async () => {
  const admin = await as('admin');
  const body = await list(admin, `/accounts?q=${enc(RUN)}&pageSize=100`);
  assert.equal(body.meta.total, 9, 'the fixture: 2 assigned + 7 free accounts');
  assert.equal(body.data.length, 9);

  const row = body.data.find((r) => r.id === fx.accounts['sofia-bitrix']);
  assert.ok(row, 'the Sofia row is in the list');
  assert.equal(row.currentAssignment.id, fx.assignments.sofia);
  assert.equal(row.currentAssignment.assignmentCode, fx.codes.sofia);
  assert.equal(row.currentAssignment.status, 'ACTIVE');
  assert.deepEqual(row.currentAssignment.employee, { id: fx.employees.sofia, fullName: 'Sofia Petrova' });
  assert.ok(row.currentAssignment.assignedAt, 'currentAssignment.assignedAt is present');
  assert.ok(!Number.isNaN(Date.parse(row.currentAssignment.assignedAt)), 'assignedAt is a date string');

  const free = body.data.find((r) => r.id === fx.accounts['free-gmail']);
  assert.equal(free.currentAssignment, null, 'a free row keeps currentAssignment null');

  // The mask is the only password the client ever sees — on every row and in the raw payload.
  for (const r of body.data) {
    assert.equal(r.password, MASK);
    assert.equal(r.hasPassword, true);
    assert.ok(!('passwordEnc' in r), 'no passwordEnc key');
  }
  assert.ok(!JSON.stringify(body).toLowerCase().includes('passwordenc'), 'no password material anywhere in the payload');

  // … and the detail route serves the same holder facts.
  const one = await admin.req('GET', `/accounts/${fx.accounts['sofia-bitrix']}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.data.currentAssignment.employee.fullName, 'Sofia Petrova');
  assert.equal(one.body.data.currentAssignment.assignedAt, row.currentAssignment.assignedAt);
});

/* ───────────────────────────── filters ───────────────────────────── */

test('GET /accounts — assigned=free|assigned is the inUse alias and both agree with meta.total', async () => {
  const admin = await as('admin');
  const q = `/accounts?q=${enc(RUN)}&pageSize=100`;

  const assigned = await list(admin, `${q}&assigned=assigned`);
  const inUseTrue = await list(admin, `${q}&inUse=true`);
  assert.equal(assigned.meta.total, 2, 'only the two held Bitrix logins');
  assert.equal(assigned.data.length, assigned.meta.total, 'meta.total agrees with the page');
  assert.deepEqual(sorted(ids(assigned.data)), sorted([fx.accounts['sofia-bitrix'], fx.accounts['elif-bitrix']]));
  assert.deepEqual(sorted(ids(inUseTrue.data)), sorted(ids(assigned.data)), 'assigned=assigned and inUse=true are the same rows');
  assert.equal(inUseTrue.meta.total, assigned.meta.total);

  const free = await list(admin, `${q}&assigned=free`);
  const inUseFalse = await list(admin, `${q}&inUse=false`);
  assert.equal(free.meta.total, 7);
  assert.equal(free.data.length, free.meta.total, 'meta.total agrees with the page');
  assert.ok(!ids(free.data).includes(fx.accounts['sofia-bitrix']), 'a held account is not free');
  assert.deepEqual(sorted(ids(inUseFalse.data)), sorted(ids(free.data)), 'assigned=free and inUse=false are the same rows');
  assert.equal(inUseFalse.meta.total, free.meta.total);

  const all = await list(admin, q);
  assert.equal(free.meta.total + assigned.meta.total, all.meta.total, 'free + assigned = everything');

  // Filters AND: naming both a value and its opposite matches nothing — and is still a 200.
  const contradiction = await list(admin, `${q}&assigned=free&inUse=true`);
  assert.equal(contradiction.meta.total, 0);
  assert.deepEqual(contradiction.data, []);
});

test('GET /accounts — employeeId narrows to the holder, roomId to everyone in that room', async () => {
  const admin = await as('admin');
  const q = `/accounts?q=${enc(RUN)}&pageSize=100`;

  const sofia = await list(admin, `${q}&employeeId=${fx.employees.sofia}`);
  assert.equal(sofia.meta.total, 1, 'Sofia holds one account');
  assert.deepEqual(ids(sofia.data), [fx.accounts['sofia-bitrix']]);
  assert.equal(sofia.data[0].currentAssignment.employee.fullName, 'Sofia Petrova');

  const elif = await list(admin, `${q}&employeeId=${fx.employees.elif}`);
  assert.deepEqual(ids(elif.data), [fx.accounts['elif-bitrix']]);

  // Ayse holds nothing (and has no room): an empty list, not an error.
  const ayse = await list(admin, `${q}&employeeId=${fx.employees.ayse}`);
  assert.equal(ayse.meta.total, 0);

  const tr1 = await list(admin, `${q}&roomId=${fx.rooms.TR1}`);
  assert.deepEqual(ids(tr1.data), [fx.accounts['sofia-bitrix']], 'TR1 = Sofia (the room of the holding assignment employee)');
  const tr2 = await list(admin, `${q}&roomId=${fx.rooms.TR2}`);
  assert.deepEqual(ids(tr2.data), [fx.accounts['elif-bitrix']], 'TR2 = Elif');

  // … and they compose with the rest of the filter set.
  const heldInTr1 = await list(admin, `${q}&roomId=${fx.rooms.TR1}&assigned=assigned`);
  assert.equal(heldInTr1.meta.total, 1);
  const freeInTr1 = await list(admin, `${q}&roomId=${fx.rooms.TR1}&assigned=free`);
  assert.equal(freeInTr1.meta.total, 0, 'Sofia holds the only TR1 account');
  const contradicts = await list(admin, `${q}&employeeId=${fx.employees.sofia}&isActive=false`);
  assert.equal(contradicts.meta.total, 0, 'both filters are applied, so nothing matches');

  // A non-uuid is the schema's 400, not a Prisma error.
  const bad = await admin.req('GET', '/accounts?employeeId=nope');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
});

test('GET /accounts — subcategory is an exact, case-insensitive match', async () => {
  const admin = await as('admin');
  const q = `/accounts?q=${enc(RUN)}&pageSize=100`;

  const upper = await list(admin, `${q}&subcategory=${enc(SUB.toUpperCase())}`);
  const lower = await list(admin, `${q}&subcategory=${enc(SUB.toLowerCase())}`);
  const exact = await list(admin, `${q}&subcategory=${enc(SUB)}`);
  assert.ok(exact.meta.total > 0, 'the fixture has accounts in that subcategory');
  assert.equal(upper.meta.total, exact.meta.total, 'upper and lower case select the same rows');
  assert.equal(lower.meta.total, exact.meta.total);
  assert.deepEqual(sorted(ids(upper.data)), sorted(ids(exact.data)));
  assert.deepEqual(sorted(ids(lower.data)), sorted(ids(exact.data)));

  // Exact, not `contains`.
  const partial = await list(admin, `${q}&subcategory=${enc(SUB.slice(0, -1))}`);
  assert.equal(partial.meta.total, 0, 'a prefix of the subcategory matches nothing');

  // … it composes: only the GMAIL rows in that subcategory, not the Bitrix ones (different subcategory).
  const gmails = await list(admin, `${q}&subcategory=${enc(SUB)}&kind=GMAIL`);
  assert.equal(gmails.meta.total, exact.meta.total, 'every account in that subcategory is a GMAIL one');
  assert.ok(gmails.data.every((r) => r.kind === 'GMAIL'));
  const crm = await list(admin, `${q}&subcategory=${enc(SUB_CRM)}`);
  assert.equal(crm.meta.total, 3, 'the three Bitrix logins share the CRM subcategory');
});

test('GET /accounts — sort=inUse walks assigned-first and keeps meta.total while paging', async () => {
  const admin = await as('admin');
  const q = `/accounts?q=${enc(RUN)}`;

  const first = await list(admin, `${q}&sort=inUse&order=desc&pageSize=2`);
  assert.equal(first.meta.total, 9);
  assert.equal(first.meta.totalPages, 5);
  assert.equal(first.data.length, 2);
  assert.ok(first.data.every((r) => r.currentAssignmentId), 'desc = assigned rows first');

  const last = await list(admin, `${q}&sort=inUse&order=desc&pageSize=2&page=5`);
  assert.equal(last.meta.total, 9, 'meta.total is the whole list, not the page');
  assert.ok(last.data.every((r) => !r.currentAssignmentId), 'free rows (null) sort last');
});

/* ───────────────────────────── bulk: active ───────────────────────────── */

test('POST /accounts/bulk/active — flips the flag, reports the unchanged rows, and survives a bad id mid-batch', async () => {
  const admin = await as('admin');
  const labels = ['bulk-a', 'bulk-b', 'bulk-c'];
  const bulkIds = labels.map((l) => fx.accounts[l]);

  // Deactivate three free accounts in one call.
  const off = await admin.req('POST', '/accounts/bulk/active', { body: { ids: bulkIds, isActive: false } });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual(sorted(off.body.data.updated), sorted(labels.map(ident)));
  assert.deepEqual(off.body.data.skipped, [], 'nothing was skipped');

  const inactive = await list(admin, `/accounts?q=${enc(RUN)}&isActive=false&pageSize=100`);
  assert.deepEqual(sorted(ids(inactive.data)), sorted(bulkIds), 'the three rows are inactive now');

  // The same call again: every id is already in that state → `unchanged`, not an error and not a second write.
  const again = await admin.req('POST', '/accounts/bulk/active', { body: { ids: bulkIds, isActive: false } });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.data.updated, []);
  assert.deepEqual(
    again.body.data.skipped.map((s) => [s.id, s.reason]),
    bulkIds.map((id) => [id, 'unchanged']),
  );

  // A duplicated id is one update and one `unchanged`, never two updates.
  const twice = await admin.req('POST', '/accounts/bulk/active', { body: { ids: [bulkIds[0], bulkIds[0]], isActive: true } });
  assert.equal(twice.status, 200);
  assert.deepEqual(twice.body.data.updated, [ident('bulk-a')]);
  assert.deepEqual(twice.body.data.skipped, [{ id: bulkIds[0], identifier: ident('bulk-a'), reason: 'unchanged' }]);

  // A bad id in the middle of the batch does not abort it.
  const ghost = randomUUID();
  const mixed = await admin.req('POST', '/accounts/bulk/active', { body: { ids: [bulkIds[1], ghost, bulkIds[2]], isActive: true } });
  assert.equal(mixed.status, 200, 'the batch is a 200 even with an unknown id');
  assert.deepEqual(sorted(mixed.body.data.updated), sorted([ident('bulk-b'), ident('bulk-c')]));
  assert.deepEqual(mixed.body.data.skipped, [{ id: ghost, identifier: null, reason: 'not found' }]);

  // One audit row per account + the summary row.
  const rows = await prisma.auditLog.count({ where: { action: 'account.bulkActive', targetId: { in: bulkIds } } });
  assert.equal(rows, 6, '3 deactivated + 1 reactivated + 2 reactivated = one row per write');
  assert.ok((await prisma.auditLog.count({ where: { action: 'account.bulkActive.summary' } })) >= 3, 'a summary row per call');
});

/* ───────────────────────────── bulk: backup ───────────────────────────── */

test('POST /accounts/bulk/backup — GMAIL flips, other kinds are skipped "not an email account"', async () => {
  const admin = await as('admin');
  const ghost = randomUUID();

  const r = await admin.req('POST', '/accounts/bulk/backup', {
    body: { ids: [fx.accounts['free-gmail'], ghost, fx.accounts['free-wa']], isWhatsAppBackup: true },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.updated, [ident('free-gmail')]);
  assert.deepEqual(r.body.data.skipped, [
    { id: ghost, identifier: null, reason: 'not found' },
    { id: fx.accounts['free-wa'], identifier: ident('free-wa'), reason: 'not an email account' },
  ]);

  const marked = await admin.req('GET', `/accounts/${fx.accounts['free-gmail']}`);
  assert.equal(marked.status, 200);
  assert.equal(marked.body.data.isWhatsAppBackup, true, 'the GMAIL row is marked');
  const untouched = await admin.req('GET', `/accounts/${fx.accounts['free-wa']}`);
  assert.equal(untouched.body.data.isWhatsAppBackup, false, 'the WhatsApp row is untouched');
  assert.equal(untouched.body.data.kind, 'WHATSAPP');

  // Already in that state → `unchanged`.
  const again = await admin.req('POST', '/accounts/bulk/backup', { body: { ids: [fx.accounts['free-gmail']], isWhatsAppBackup: true } });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.data.updated, []);
  assert.deepEqual(again.body.data.skipped, [{ id: fx.accounts['free-gmail'], identifier: ident('free-gmail'), reason: 'unchanged' }]);

  // … and back off again (the UI's Unmark).
  const off = await admin.req('POST', '/accounts/bulk/backup', { body: { ids: [fx.accounts['free-gmail']], isWhatsAppBackup: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body.data.updated, [ident('free-gmail')]);

  assert.equal(await prisma.auditLog.count({ where: { action: 'account.bulkBackup', targetId: fx.accounts['free-gmail'] } }), 2, 'mark + unmark');
  assert.ok((await prisma.auditLog.count({ where: { action: 'account.bulkBackup.summary' } })) >= 3, 'a summary row per call');
});

/* ───────────────────────────── bulk: delete ───────────────────────────── */

test('POST /accounts/bulk/delete — one deleted, an assigned one and a history one refused with the server reason', async () => {
  const admin = await as('admin');
  const summariesBefore = await prisma.auditLog.count({ where: { action: 'account.bulkDelete.summary' } });

  const r = await admin.req('POST', '/accounts/bulk/delete', {
    body: { ids: [fx.accounts['sofia-bitrix'], fx.accounts['history-bitrix'], fx.accounts['clean-gmail']] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.deleted, [ident('clean-gmail')]);
  assert.deepEqual(r.body.data.skipped, [
    { id: fx.accounts['sofia-bitrix'], identifier: ident('sofia-bitrix'), reason: 'assigned to Sofia Petrova — return the handover first' },
    { id: fx.accounts['history-bitrix'], identifier: ident('history-bitrix'), reason: 'used in a handover — set it inactive instead' },
  ]);

  // The clean row is gone; the two refused rows are untouched (not deactivated behind the caller's back).
  assert.equal((await admin.req('GET', `/accounts/${fx.accounts['clean-gmail']}`)).status, 404);
  for (const label of ['sofia-bitrix', 'history-bitrix']) {
    const row = await admin.req('GET', `/accounts/${fx.accounts[label]}`);
    assert.equal(row.status, 200, `the "${label}" row still exists`);
    assert.equal(row.body.data.isActive, true, `the "${label}" row was not touched`);
  }

  // Never cascaded: the handover that holds the account is still there and still ACTIVE.
  const asg = await admin.req('GET', `/assignments/${fx.assignments.sofia}`);
  assert.equal(asg.status, 200);
  assert.equal(asg.body.data.status, 'ACTIVE');

  // One audit row for the deleted account + exactly one summary row for this call.
  assert.equal(await prisma.auditLog.count({ where: { action: 'account.bulkDelete', targetId: fx.accounts['clean-gmail'] } }), 1);
  assert.equal(await prisma.auditLog.count({ where: { action: 'account.bulkDelete.summary' } }), summariesBefore + 1);
  assert.equal(await prisma.auditLog.count({ where: { action: 'account.bulkDelete', targetId: fx.accounts['sofia-bitrix'] } }), 0, 'a refused row writes no delete row');

  // A bad id mid-batch does not abort the delete either.
  const ghost = randomUUID();
  const second = await admin.req('POST', '/accounts/bulk/delete', { body: { ids: [ghost, fx.accounts['bulk-c']] } });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.data.deleted, [ident('bulk-c')]);
  assert.deepEqual(second.body.data.skipped, [{ id: ghost, identifier: null, reason: 'not found' }]);
  assert.equal((await admin.req('GET', `/accounts/${fx.accounts['bulk-c']}`)).status, 404);
});

/* ───────────────────────────── the schema's edges ───────────────────────────── */

test('bulk bodies are 1..100 uuids and a boolean flag — anything else is a 400 before any work is done', async () => {
  const admin = await as('admin');
  const tooMany = Array.from({ length: 101 }, () => randomUUID()); // the cap is 100

  for (const [path, body] of [
    ['/accounts/bulk/active', { ids: tooMany, isActive: false }],
    ['/accounts/bulk/active', { ids: [], isActive: false }],
    ['/accounts/bulk/active', { ids: [fx.accounts['free-gmail']] }],
    ['/accounts/bulk/backup', { ids: tooMany, isWhatsAppBackup: true }],
    ['/accounts/bulk/delete', { ids: tooMany }],
    ['/accounts/bulk/delete', { ids: ['not-a-uuid'] }],
  ]) {
    const r = await admin.req('POST', path, { body });
    assert.equal(r.status, 400, `${path} ${JSON.stringify(body).slice(0, 90)}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  }

  // 100 ids is allowed (and simply finds nothing).
  const hundred = Array.from({ length: 100 }, () => randomUUID());
  const ok = await admin.req('POST', '/accounts/bulk/delete', { body: { ids: hundred } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.deleted.length, 0);
  assert.equal(ok.body.data.skipped.length, 100);
});

/* ───────────────────────────── access control ───────────────────────────── */

test('bulk is ADMIN/MANAGER only — a TEAM_LEADER never reaches it (accounts stay IT-only), a MANAGER may act', async () => {
  const tl = await as('tl.tr1');
  // NOTE: in this codebase `accounts:read` is ADMIN/MANAGER (README §9 — credentials are IT-only), so the TEAM_LEADER
  // is refused the LIST as well; the "reader who is not an admin" whose bulk rights are checked here is the MANAGER.
  assert.equal((await tl.req('GET', '/accounts')).status, 403, 'TEAM_LEADER has no accounts access');

  for (const [path, body] of [
    ['/accounts/bulk/active', { ids: [fx.accounts['bulk-a']], isActive: false }],
    ['/accounts/bulk/backup', { ids: [fx.accounts['bulk-a']], isWhatsAppBackup: true }],
    ['/accounts/bulk/delete', { ids: [fx.accounts['bulk-a']] }],
  ]) {
    const r = await tl.req('POST', path, { body });
    assert.equal(r.status, 403, `${path} as TEAM_LEADER: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'FORBIDDEN');
  }
  // … and nothing happened to the row.
  const afterTl = await prisma.account.findUnique({ where: { id: fx.accounts['bulk-a'] }, select: { isActive: true, isWhatsAppBackup: true } });
  assert.deepEqual(afterTl, { isActive: true, isWhatsAppBackup: false });

  // A MANAGER reads the masked list and may bulk-edit it.
  const mgr = await as('manager');
  const read = await mgr.req('GET', '/accounts?pageSize=5');
  assert.equal(read.status, 200);
  assert.ok(read.body.data.every((r) => r.password === MASK && !('passwordEnc' in r)), 'MANAGER sees masks only');

  const act = await mgr.req('POST', '/accounts/bulk/active', { body: { ids: [fx.accounts['bulk-a']], isActive: false } });
  assert.equal(act.status, 200, JSON.stringify(act.body));
  assert.deepEqual(act.body.data.updated, [ident('bulk-a')]);

  // The single-record write stays ADMIN-only: a MANAGER cannot PATCH the row it just bulk-flipped.
  const patch = await mgr.req('PATCH', `/accounts/${fx.accounts['bulk-a']}`, { body: { notes: 'manager edit' } });
  assert.equal(patch.status, 403, 'accounts:write is still ADMIN');
});
