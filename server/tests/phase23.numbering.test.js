'use strict';
/**
 * Phase 23 — card BE-23B (docs/PHASE_23_CODE_SEQUENCES.md §2): Settings → Numbering.
 *
 *   GET  /admin/numbering          → [{ prefix, next, lastUsed, items }] for every asset code prefix, then "A"
 *   POST /admin/numbering/:prefix  { next } → the same row, after that prefix's sequence was set to `next`
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) on its own scratch database and builds its own categories
 * (prefixes PNB and PNC) through the API, so the seeded sequences are only ever READ here — never moved:
 *
 *   createdb p23_numbering
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p23_numbering?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3184 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3184 node --test tests/phase23.numbering.test.js
 *
 * Every test calls reset() first: it deletes the two fixture categories (and their assets), drops their sequences
 * and — only when the database holds no "A-…" handover at all, which the suite asserts — drops assignment_code_seq
 * so the seeded "A" row starts at 1 again. Needs the standard seed (the admin / tl.tr1 logins and the Phones
 * category, so PHN is a real prefix with real codes behind it).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase23.numbering.test.js needs BASE_URL (your own server, e.g. http://localhost:3184)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase23.numbering.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');

/* ───────────────────────────── tiny API client (same shape as the other phase tests) ───────────────────────────── */

const PW = { admin: 'Admin#12345', 'tl.tr1': 'Leader#12345' };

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

/** The category whose sequence this suite moves (and the codes it generates). */
const FIXTURE_CATEGORIES = [
  { name: 'P23 Numbering', prefix: 'PNB' },
  { name: 'P23 Empty prefix', prefix: 'PNC' }, // stays without assets: the "empty prefix" case
];
const fixturePrefixes = FIXTURE_CATEGORIES.map((c) => c.prefix);
const fx = {};

/** Delete everything this suite can have made, and put both sequences back to "never used". */
async function reset() {
  const categories = await prisma.assetCategory.findMany({
    where: { codePrefix: { in: fixturePrefixes } },
    select: { id: true },
  });
  const ids = categories.map((c) => c.id);
  if (ids.length) {
    await prisma.asset.deleteMany({ where: { categoryId: { in: ids } } });
    await prisma.assetCategory.deleteMany({ where: { id: { in: ids } } });
  }
  for (const prefix of fixturePrefixes) await prisma.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS "asset_code_seq_${prefix.toLowerCase()}"`);
  await prisma.auditLog.deleteMany({ where: { action: 'numbering.update' } });

  // The assignments row is only asserted from a known state; a database that already holds "A-…" handovers is not
  // a scratch database for this suite (the sequence must never be dropped under real codes).
  const handovers = await prisma.assignment.count({ where: { assignmentCode: { startsWith: 'A-' } } });
  assert.equal(handovers, 0, 'this suite needs a scratch database with no "A-…" assignment codes');
  await prisma.$executeRawUnsafe('DROP SEQUENCE IF EXISTS "assignment_code_seq"');
}

/** Reset, then recreate the two fixture categories through the real API (as ADMIN). */
async function setup() {
  await reset();
  const a = await as('admin');
  for (const cat of FIXTURE_CATEGORIES) {
    const r = await a.req('POST', '/asset-categories', { body: { name: cat.name, codePrefix: cat.prefix } });
    assert.equal(r.status, 201, `create category ${cat.prefix}: ${JSON.stringify(r.body)}`);
    fx[cat.prefix] = r.body.data;
  }
}

async function makeAsset(prefix, name) {
  const a = await as('admin');
  const r = await a.req('POST', '/assets', { body: { categoryId: fx[prefix].id, name } });
  assert.equal(r.status, 201, `create asset ${name}: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

async function numbering() {
  const a = await as('admin');
  const r = await a.req('GET', '/admin/numbering');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
}

const rowFor = (rows, prefix) => rows.find((r) => r.prefix === prefix);

function setNext(prefix, next) {
  return as('admin').then((a) => a.req('POST', `/admin/numbering/${prefix}`, { body: { next } }));
}

before(async () => {
  await setup();
  assert.ok(await prisma.assetCategory.findFirst({ where: { codePrefix: 'PHN' } }), 'the seed is loaded (a PHN category)');
});

after(async () => {
  await reset();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. the payload the owner sees, and a set that holds (DoD) ───────────────────────────── */

test('GET — one row per prefix (assets then "A"); POST above the max → the next asset takes that number', async () => {
  await setup();
  await makeAsset('PNB', 'P23 fixture 1');
  await makeAsset('PNB', 'P23 fixture 2');

  const rows = await numbering();
  console.log('\nGET /admin/numbering payload:\n' + JSON.stringify(rows, null, 2) + '\n');

  // Shape: exactly the four keys the panel draws, one row per prefix, "A" last.
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['items', 'lastUsed', 'next', 'prefix'], JSON.stringify(row));
    assert.equal(typeof row.prefix, 'string');
    for (const k of ['next', 'lastUsed', 'items']) assert.equal(typeof row[k], 'number', `${row.prefix}.${k}`);
  }
  assert.equal(rows.at(-1).prefix, 'A', 'the assignments prefix is the last row');
  assert.deepEqual(rowFor(rows, 'A'), { prefix: 'A', next: 1, lastUsed: 0, items: 0 }, 'nothing handed over yet');

  // The seeded phones: PHN-000001…PHN-000005 exist (this suite never moves that sequence).
  const phn = rowFor(rows, 'PHN');
  assert.ok(phn, 'the seeded Phones prefix is listed');
  assert.ok(phn.items >= 5 && phn.lastUsed >= 5 && phn.next >= 6, `the seeded phones are counted: ${JSON.stringify(phn)}`);

  // Our own prefix, before anything is set: two codes, so the next one is 3.
  assert.deepEqual(rowFor(rows, 'PNB'), { prefix: 'PNB', next: 3, lastUsed: 2, items: 2 });
  assert.deepEqual(rowFor(rows, 'PNC'), { prefix: 'PNC', next: 1, lastUsed: 0, items: 0 });

  // Set the next code well above the max, and prove the very next asset uses it.
  const set = await setNext('PNB', 91);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.data, { prefix: 'PNB', next: 91, lastUsed: 2, items: 2 });

  const created = await makeAsset('PNB', 'P23 fixture 91');
  assert.equal(created.code, 'PNB-000091', 'the next-created code is exactly the number that was set');

  assert.deepEqual(rowFor(await numbering(), 'PNB'), { prefix: 'PNB', next: 92, lastUsed: 91, items: 3 });
});

/* ───────────────────────────── 2. the refusal that prevents duplicates ───────────────────────────── */

test('POST at or below the highest code in use → 409 carrying the max, and nothing moves', async () => {
  await setup();
  await makeAsset('PNB', 'P23 refusal 1');
  await makeAsset('PNB', 'P23 refusal 2');

  const before = await numbering();
  for (const next of [2, 1]) {
    const r = await setNext('PNB', next);
    console.log(`\nPOST /admin/numbering/PNB { next: ${next} } → ${r.status}\n` + JSON.stringify(r.body, null, 2) + '\n');
    assert.equal(r.status, 409, `next=${next}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'CONFLICT');
    assert.deepEqual(r.body.error.details, { prefix: 'PNB', max: 2, requested: next }, JSON.stringify(r.body.error));
    assert.match(r.body.error.message, /PNB-000002/, 'the refusal names the highest code in use');
  }
  // Below 1 is not a number the generator can produce at all — the body schema refuses it before any read.
  for (const next of [0, -5]) {
    const r = await setNext('PNB', next);
    assert.equal(r.status, 400, `next=${next}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  }
  // A refusal never touches the sequence: the next asset is still PNB-000003.
  assert.deepEqual(await numbering(), before, 'a refused set changes nothing');
  assert.equal((await makeAsset('PNB', 'P23 refusal 3')).code, 'PNB-000003');
});

/* ───────────────────────────── 3. an unknown prefix ───────────────────────────── */

test('POST for a prefix nobody knows → 404 (and it is not listed by GET)', async () => {
  await setup();
  const r = await setNext('ZZZ', 10);
  assert.equal(r.status, 404, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'NOT_FOUND');
  assert.match(r.body.error.message, /ZZZ/);
  assert.equal(rowFor(await numbering(), 'ZZZ'), undefined);
});

/* ───────────────────────────── 4. strictly ADMIN ───────────────────────────── */

test('RBAC — 401 without a session, 403 for a TEAM_LEADER (GET and POST)', async () => {
  await setup();

  const anonymous = new Client();
  assert.equal((await anonymous.req('GET', '/admin/numbering')).status, 401);
  assert.equal((await anonymous.req('POST', '/admin/numbering/PNB', { body: { next: 10 } })).status, 401);

  const tl = await as('tl.tr1');
  const read = await tl.req('GET', '/admin/numbering');
  assert.equal(read.status, 403, JSON.stringify(read.body));
  assert.equal(read.body.error.code, 'FORBIDDEN');
  const write = await tl.req('POST', '/admin/numbering/PNB', { body: { next: 10 } });
  assert.equal(write.status, 403, JSON.stringify(write.body));
  assert.equal(write.body.error.code, 'FORBIDDEN');

  // The TEAM_LEADER's attempt left the sequence alone.
  assert.deepEqual(rowFor(await numbering(), 'PNB'), { prefix: 'PNB', next: 1, lastUsed: 0, items: 0 });
});

/* ───────────────────────────── 5. the audit trail ───────────────────────────── */

test('audit — one numbering.update row carrying the prefix, the old value and the new one', async () => {
  await setup();
  await makeAsset('PNB', 'P23 audit 1');
  await makeAsset('PNB', 'P23 audit 2'); // sequence next = 3

  const auditBefore = await prisma.auditLog.count({ where: { action: 'numbering.update' } });
  assert.equal((await setNext('PNB', 91)).status, 200);
  assert.equal(await prisma.auditLog.count({ where: { action: 'numbering.update' } }), auditBefore + 1, 'exactly one row per change');

  const row = await prisma.auditLog.findFirst({ where: { action: 'numbering.update' }, orderBy: { createdAt: 'desc' } });
  assert.equal(row.targetType, 'CodeSequence');
  assert.equal(row.targetId, 'PNB');
  assert.deepEqual(row.meta, { prefix: 'PNB', old: 3, new: 91 });
  assert.equal(row.actorId, (await prisma.user.findUnique({ where: { username: 'admin' } })).id);

  // A refused set is not a change and leaves no audit row behind.
  assert.equal((await setNext('PNB', 2)).status, 409);
  assert.equal(await prisma.auditLog.count({ where: { action: 'numbering.update' } }), auditBefore + 1);
});

/* ───────────────────────────── 6. an empty prefix ───────────────────────────── */

test('an empty prefix — setting it works and its first code is the number set', async () => {
  await setup();
  assert.deepEqual(rowFor(await numbering(), 'PNC'), { prefix: 'PNC', next: 1, lastUsed: 0, items: 0 }, 'no PNC asset exists');

  // With nothing in use, 1 is legal (the refusal is only "at or below a code that exists").
  const first = await setNext('PNC', 1);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal((await makeAsset('PNC', 'P23 empty 1')).code, 'PNC-000001');

  const raised = await setNext('PNC', 41);
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.deepEqual(raised.body.data, { prefix: 'PNC', next: 41, lastUsed: 1, items: 1 });
  assert.equal((await makeAsset('PNC', 'P23 empty 41')).code, 'PNC-000041');
  assert.deepEqual(rowFor(await numbering(), 'PNC'), { prefix: 'PNC', next: 42, lastUsed: 41, items: 2 });
});

/* ───────────────────────────── 7. the assignments prefix ───────────────────────────── */

test('the "A" row moves the assignment sequence (not an asset one)', async () => {
  await setup();
  assert.deepEqual(rowFor(await numbering(), 'A'), { prefix: 'A', next: 1, lastUsed: 0, items: 0 });

  const set = await setNext('A', 134);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.data, { prefix: 'A', next: 134, lastUsed: 0, items: 0 });
  const audit = await prisma.auditLog.findFirst({ where: { action: 'numbering.update' }, orderBy: { createdAt: 'desc' } });
  assert.deepEqual(audit.meta, { prefix: 'A', old: 1, new: 134 });

  // The database itself will hand 134 to the next handover code (contract §7.1: A-000134).
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT nextval('assignment_code_seq')::int AS n`);
  assert.equal(n, 134);
  assert.deepEqual(rowFor(await numbering(), 'A'), { prefix: 'A', next: 135, lastUsed: 0, items: 0 });
});
