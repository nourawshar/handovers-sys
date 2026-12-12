'use strict';
/**
 * Phase 22 — card BE-22A (docs/PHASE_22_ACCOUNTS_UI_PURGE.md §3): Settings → "Clean up old data" can purge old
 * ACCOUNTS through the same preview/apply/typed-DELETE/audit machinery as assignments and assets.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and builds its own rows through the accounts API and Prisma,
 * so the file can be run twice. Point it at your own server + scratch database, never the dev server behind :4000
 * or handovers_dev:
 *
 *   createdb p22_purge
 *   DATABASE_URL='postgresql://postgres:postgres@localhost:5432/p22_purge?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3182 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3182 node --test tests/phase22.purge-accounts.test.js
 *
 * Every test calls reset() first, so the fixtures of one test can never leak into the next: the preview counts are
 * asserted exactly, and a leftover account would make them lie. Needs the standard seed (admin / manager logins,
 * Sofia Petrova (TR1), Elif Demir (TR2), the Phones category).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase22.purge-accounts.test.js needs BASE_URL (your own server, e.g. http://localhost:3182)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase22.purge-accounts.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to purge rows on handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client (same shape as the other phase tests) ───────────────────────────── */

const PW = { admin: 'Admin#12345', manager: 'Manager#12345' };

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
    return { status: res.status, body: json, headers: res.headers };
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

/* ───────────────────────────── fixtures ───────────────────────────── */

const ASSIGNMENT_PREFIX = 'P22-';
const ASSET_PREFIX = 'P22 ';
const ACCOUNT_PREFIX = 'p22-';
const DAY_MS = 24 * 3600 * 1000;
const dayAgo = (n) => new Date(Date.now() - n * DAY_MS);

const CUTOFF = dayAgo(3); // the usual purge filter: older than three days

let adminUser;
const fx = {};

/** Delete every fixture row this suite can have made (and the purge audit rows), so each test starts clean. */
async function reset() {
  const rows = await prisma.assignment.findMany({
    where: { assignmentCode: { startsWith: ASSIGNMENT_PREFIX } },
    select: { id: true },
  });
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: ids } } });
    // The phone detail (the handover-history reference) cascades from its assignment.
    await prisma.assignment.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.account.deleteMany({ where: { identifier: { startsWith: ACCOUNT_PREFIX } } });
  await prisma.asset.deleteMany({ where: { name: { startsWith: ASSET_PREFIX } } });
  await prisma.auditLog.deleteMany({ where: { action: 'admin.purge' } });
}

/**
 * An account through the real API (so passwordEnc is encrypted the way the app does it), then back-dated: the create
 * route always stamps createdAt = now(), and `olderThan` is exactly what this suite has to prove.
 */
async function makeAccount({ identifier, kind = 'GMAIL', isActive = true, age = 40 }) {
  const a = await as('admin');
  const created = await a.req('POST', '/accounts', {
    body: { kind, identifier: `${ACCOUNT_PREFIX}${identifier}`, password: 'Passw0rd!x', isActive },
  });
  assert.equal(created.status, 201, `create account ${identifier}: ${JSON.stringify(created.body)}`);
  await prisma.account.update({ where: { id: created.body.data.id }, data: { createdAt: dayAgo(age) } });
  return { ...created.body.data, createdAt: dayAgo(age) };
}

/** A handover row with a primary asset, so a real Assignment exists to hold / reference an account. */
async function makeAssignment({ code, employee, status = 'ACTIVE', age = 40 }) {
  const asset = await prisma.asset.create({
    data: { code: `${ASSET_PREFIX}${code}`, categoryId: fx.phonesCat.id, name: `${ASSET_PREFIX}${code}` },
  });
  return prisma.assignment.create({
    data: {
      assignmentCode: code,
      type: 'GENERAL',
      employeeId: employee.id,
      assetId: asset.id,
      status,
      assignedAt: dayAgo(age + 10),
      returnedAt: status === 'ACTIVE' ? null : dayAgo(age),
      createdById: adminUser.id,
    },
  });
}

/** The account the owner must not be able to purge: it is held right now. */
async function hold(account, code, employee) {
  const assignment = await makeAssignment({ code, employee });
  await prisma.account.update({ where: { id: account.id }, data: { currentAssignmentId: assignment.id } });
  return assignment;
}

/** The other refusal: a returned phone handover still names this account as its Bitrix login. */
async function useInHistory(account, code, employee) {
  const assignment = await makeAssignment({ code, employee, status: 'RETURNED' });
  await prisma.phoneAssignmentDetail.create({ data: { assignmentId: assignment.id, bitrixAccountId: account.id } });
  return assignment;
}

async function preview(body) {
  const a = await as('admin');
  const r = await a.req('POST', '/admin/purge/preview', { body });
  assert.equal(r.status, 200, `preview ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

async function applyPurge(body) {
  const a = await as('admin');
  const r = await a.req('POST', '/admin/purge/apply', { body: { ...body, confirm: 'DELETE' } });
  assert.equal(r.status, 200, `apply ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

const labels = (rows) => rows.map((r) => r.label).sort();
const idSet = (rows) => new Set(rows.map((r) => r.id));

before(async () => {
  await reset();
  adminUser = await prisma.user.findUnique({ where: { username: 'admin' } });
  fx.sofia = await prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } }); // Call Center / TR1
  fx.elif = await prisma.employee.findFirst({ where: { fullName: 'Elif Demir' } }); // Call Center / TR2
  fx.phonesCat = await prisma.assetCategory.findFirst({ where: { name: 'Phones', parentId: null } });
  assert.ok(adminUser && fx.sofia && fx.elif && fx.phonesCat, 'the seed is loaded (admin, Sofia Petrova, Elif Demir, Phones)');
});

after(async () => {
  await reset();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. the payload the owner sees (DoD) ───────────────────────────── */

test('preview — 2 accounts deletable, 1 blocked assigned (with the holder), 1 blocked by handover history', async () => {
  await reset();
  const clean1 = await makeAccount({ identifier: 'clean-gmail@gmai.com', kind: 'GMAIL', age: 120 });
  const clean2 = await makeAccount({ identifier: 'clean-bitrix@bitrix.com', kind: 'BITRIX', age: 90 });
  const assigned = await makeAccount({ identifier: 'assigned@gmai.com', kind: 'GMAIL', age: 120 });
  const history = await makeAccount({ identifier: 'history@bitrix.com', kind: 'BITRIX', age: 120 });

  await hold(assigned, 'P22-HELD', fx.sofia);
  await useInHistory(history, 'P22-HISTORY', fx.elif);

  const filter = { olderThan: CUTOFF.toISOString() };
  const data = await preview({ entity: 'accounts', filter });
  console.log('\nPOST /admin/purge/preview (entity: "accounts") payload:\n' + JSON.stringify(data, null, 2) + '\n');

  assert.equal(data.entity, 'accounts');
  assert.equal(data.willDelete, 2, JSON.stringify(data));
  assert.deepEqual(labels(data.blocked), [`${ACCOUNT_PREFIX}assigned@gmai.com`, `${ACCOUNT_PREFIX}history@bitrix.com`]);
  assert.equal(data.blockedTotal, 2, JSON.stringify(data.blocked));
  assert.equal(data.keptTotal, 0, 'accounts carry no keep-list');
  assert.deepEqual(data.kept, []);
  assert.equal(data.activeCandidates, 0);
  assert.deepEqual(data.activeHint, { key: 'purge.activeHint', params: { count: 0 } });
  assert.deepEqual(
    [...data.sample].sort(),
    [`${ACCOUNT_PREFIX}clean-bitrix@bitrix.com`, `${ACCOUNT_PREFIX}clean-gmail@gmai.com`],
    'the two clean accounts are the deletable plan',
  );

  const reasons = new Map(data.blocked.map((b) => [b.label, b.reason]));
  assert.equal(reasons.get(`${ACCOUNT_PREFIX}assigned@gmai.com`), 'assigned to Sofia Petrova — return the handover first');
  assert.equal(reasons.get(`${ACCOUNT_PREFIX}history@bitrix.com`), 'used in a handover — set it inactive instead');

  // The shared row shape carries the account kind in `status` and the active flag on its own field.
  const byId = new Map(data.blocked.map((b) => [b.id, b]));
  assert.equal(byId.get(assigned.id).status, 'GMAIL');
  assert.equal(byId.get(history.id).status, 'BITRIX');
  assert.equal(byId.get(assigned.id).isActive, true);
  assert.equal(idSet(data.blocked).has(clean1.id), false);
  assert.equal(idSet(data.blocked).has(clean2.id), false);
});

/* ───────────────────────────── 2. apply deletes only the clean rows ───────────────────────────── */

test('apply DELETE — removes only the clean account, leaves the assigned and the history ones intact, audits it', async () => {
  await reset();
  const clean = await makeAccount({ identifier: 'apply-clean@gmai.com', kind: 'GMAIL', age: 120 });
  const assigned = await makeAccount({ identifier: 'apply-assigned@gmai.com', kind: 'GMAIL', age: 120 });
  const history = await makeAccount({ identifier: 'apply-history@bitrix.com', kind: 'BITRIX', age: 120 });
  const held = await hold(assigned, 'P22-APPLY-HELD', fx.sofia);
  const usedIn = await useInHistory(history, 'P22-APPLY-HISTORY', fx.elif);

  const auditBefore = await prisma.auditLog.count({ where: { action: 'admin.purge' } });
  const filter = { olderThan: CUTOFF.toISOString() };
  const applied = await applyPurge({ entity: 'accounts', filter });
  assert.deepEqual(applied, { entity: 'accounts', deleted: 1, blocked: 2, kept: 0 }, JSON.stringify(applied));

  assert.equal(await prisma.account.findUnique({ where: { id: clean.id } }), null, 'the clean account is gone');
  const heldRow = await prisma.account.findUnique({ where: { id: assigned.id } });
  assert.ok(heldRow, 'an assigned account is never deleted');
  assert.equal(heldRow.currentAssignmentId, held.id, 'its binding is untouched');
  assert.ok(await prisma.account.findUnique({ where: { id: history.id } }), 'a history-referenced account is never deleted');
  assert.equal(
    await prisma.phoneAssignmentDetail.findUnique({ where: { assignmentId: usedIn.id } }).then((d) => d?.bitrixAccountId),
    history.id,
    'the returned handover still names its Bitrix account (the FK is SET NULL — a purge must not fire it)',
  );

  // The audit row keeps the Phase 15 shape: one row, the filter, the counts, targetType Account.
  assert.equal(await prisma.auditLog.count({ where: { action: 'admin.purge' } }), auditBefore + 1);
  const audit = await prisma.auditLog.findFirst({ where: { action: 'admin.purge' }, orderBy: { createdAt: 'desc' } });
  assert.equal(audit.targetType, 'Account');
  assert.equal(audit.targetId, null);
  assert.deepEqual(audit.meta, { entity: 'accounts', filter, deleted: 1, blocked: 2, kept: 0 });
});

/* ───────────────────────────── 3. the typed gate ───────────────────────────── */

test('the typed gate — anything but DELETE is a 400 and deletes nothing', async () => {
  await reset();
  const clean = await makeAccount({ identifier: 'gate-clean@gmai.com', age: 120 });
  const filter = { olderThan: CUTOFF.toISOString() };
  const a = await as('admin');

  for (const confirm of ['delete', 'Delete', '', 'DELETE ', 'DELETED']) {
    const r = await a.req('POST', '/admin/purge/apply', { body: { entity: 'accounts', filter, confirm } });
    assert.equal(r.status, 400, `confirm=${JSON.stringify(confirm)}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  }
  const missingConfirm = await a.req('POST', '/admin/purge/apply', { body: { entity: 'accounts', filter } });
  assert.equal(missingConfirm.status, 400, JSON.stringify(missingConfirm.body));
  assert.equal(missingConfirm.body.error.code, 'VALIDATION_ERROR');

  assert.ok(await prisma.account.findUnique({ where: { id: clean.id } }), 'a refused confirmation never deletes a row');
});

/* ───────────────────────────── 4. kind / isActive / olderThan narrow correctly ───────────────────────────── */

test('filters — kind, isActive and olderThan each narrow the preview (and combine)', async () => {
  await reset();
  const a = await as('admin');
  await makeAccount({ identifier: 'f-gmail-old@gmai.com', kind: 'GMAIL', isActive: true, age: 120 });
  await makeAccount({ identifier: 'f-gmail-new@gmai.com', kind: 'GMAIL', isActive: true, age: 1 });
  await makeAccount({ identifier: 'f-bitrix-old-active@bitrix.com', kind: 'BITRIX', isActive: true, age: 120 });
  await makeAccount({ identifier: 'f-bitrix-old-off@bitrix.com', kind: 'BITRIX', isActive: false, age: 120 });

  const old = { olderThan: CUTOFF.toISOString() };
  const oldRows = await preview({ entity: 'accounts', filter: old });
  assert.equal(oldRows.willDelete, 3, JSON.stringify(oldRows));
  assert.deepEqual([...oldRows.sample].sort(), [
    `${ACCOUNT_PREFIX}f-bitrix-old-active@bitrix.com`,
    `${ACCOUNT_PREFIX}f-bitrix-old-off@bitrix.com`,
    `${ACCOUNT_PREFIX}f-gmail-old@gmai.com`,
  ]);

  const gmail = await preview({ entity: 'accounts', filter: { ...old, kind: 'GMAIL' } });
  assert.equal(gmail.willDelete, 1, JSON.stringify(gmail));
  assert.deepEqual(gmail.sample, [`${ACCOUNT_PREFIX}f-gmail-old@gmai.com`]);

  // Older than the cutoff narrows out the freshly seeded accounts, so every count below is the fixture's own.
  const bitrix = await preview({ entity: 'accounts', filter: { ...old, kind: 'BITRIX' } });
  assert.equal(bitrix.willDelete, 2, JSON.stringify(bitrix));
  assert.deepEqual([...bitrix.sample].sort(), [
    `${ACCOUNT_PREFIX}f-bitrix-old-active@bitrix.com`,
    `${ACCOUNT_PREFIX}f-bitrix-old-off@bitrix.com`,
  ]);

  const inactive = await preview({ entity: 'accounts', filter: { ...old, isActive: false } });
  assert.equal(inactive.willDelete, 1, JSON.stringify(inactive));
  assert.deepEqual(inactive.sample, [`${ACCOUNT_PREFIX}f-bitrix-old-off@bitrix.com`]);

  const combined = await preview({ entity: 'accounts', filter: { ...old, kind: 'BITRIX', isActive: true } });
  assert.equal(combined.willDelete, 1, JSON.stringify(combined));
  assert.deepEqual(combined.sample, [`${ACCOUNT_PREFIX}f-bitrix-old-active@bitrix.com`]);

  const nothing = await preview({ entity: 'accounts', filter: { ...old, kind: 'WHATSAPP' } });
  assert.equal(nothing.willDelete, 0, JSON.stringify(nothing));

  // A status-shaped filter belongs to the other entities only — accounts have no status enum.
  const badStatus = await a.req('POST', '/admin/purge/preview', { body: { entity: 'accounts', filter: { status: ['RETURNED'] } } });
  assert.equal(badStatus.status, 400, JSON.stringify(badStatus.body));
  assert.equal(badStatus.body.error.code, 'VALIDATION_ERROR');
});

/* ───────────────────────────── 5. keep is refused for accounts ───────────────────────────── */

test('keep — any keep block is a 400 for accounts (including the empty {}), null is "no keep"', async () => {
  await reset();
  await makeAccount({ identifier: 'keep-clean@gmai.com', age: 120 });
  const a = await as('admin');
  const filter = { olderThan: CUTOFF.toISOString() };

  for (const keep of [{}, { departmentTeamIds: [] }, { roomIds: [fx.sofia.roomId ?? '00000000-0000-0000-0000-000000000000'] }, { employeeIds: [fx.sofia.id] }]) {
    const r = await a.req('POST', '/admin/purge/preview', { body: { entity: 'accounts', filter, keep } });
    assert.equal(r.status, 400, `keep=${JSON.stringify(keep)}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error.details[0].message, /keep is not available for entity "accounts"/);

    const applied = await a.req('POST', '/admin/purge/apply', { body: { entity: 'accounts', filter, keep, confirm: 'DELETE' } });
    assert.equal(applied.status, 400, `apply keep=${JSON.stringify(keep)}: ${JSON.stringify(applied.body)}`);
  }

  // null is read exactly like "no keep block" (the other entities accept nullish too), and the preview still works.
  const nullKeep = await preview({ entity: 'accounts', filter, keep: null });
  assert.equal(nullKeep.willDelete, 1, JSON.stringify(nullKeep));
});

/* ───────────────────────────── 6. strictly ADMIN ───────────────────────────── */

test('RBAC — 401 without a session and 403 for a non-admin', async () => {
  await reset();
  const filter = { olderThan: CUTOFF.toISOString() };

  const anonymous = new Client();
  const noSession = await anonymous.req('POST', '/admin/purge/preview', { body: { entity: 'accounts', filter } });
  assert.equal(noSession.status, 401, JSON.stringify(noSession.body));
  const noSessionApply = await anonymous.req('POST', '/admin/purge/apply', { body: { entity: 'accounts', filter, confirm: 'DELETE' } });
  assert.equal(noSessionApply.status, 401, JSON.stringify(noSessionApply.body));

  const manager = await as('manager');
  const forbidden = await manager.req('POST', '/admin/purge/preview', { body: { entity: 'accounts', filter } });
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body));
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');
  const forbiddenApply = await manager.req('POST', '/admin/purge/apply', { body: { entity: 'accounts', filter, confirm: 'DELETE' } });
  assert.equal(forbiddenApply.status, 403, JSON.stringify(forbiddenApply.body));
});

/* ───────────────────────────── 7. a 0-delete purge writes no audit row ───────────────────────────── */

test('nothing deletable — apply reports 0 and writes no audit row (the Phase 16 rule holds for accounts)', async () => {
  await reset();
  const assigned = await makeAccount({ identifier: 'only-assigned@gmai.com', age: 120 });
  await hold(assigned, 'P22-ONLY-HELD', fx.sofia);

  const filter = { olderThan: CUTOFF.toISOString() };
  const data = await preview({ entity: 'accounts', filter });
  assert.equal(data.willDelete, 0, JSON.stringify(data));
  assert.equal(data.blockedTotal, 1, JSON.stringify(data.blocked));

  const auditBefore = await prisma.auditLog.count({ where: { action: 'admin.purge' } });
  const applied = await applyPurge({ entity: 'accounts', filter });
  assert.deepEqual(applied, { entity: 'accounts', deleted: 0, blocked: 1, kept: 0 });
  assert.equal(await prisma.auditLog.count({ where: { action: 'admin.purge' } }), auditBefore, 'a 0-delete purge is not history worth logging');
  assert.ok(await prisma.account.findUnique({ where: { id: assigned.id } }));
});
