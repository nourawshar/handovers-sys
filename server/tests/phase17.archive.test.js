'use strict';
/**
 * Phase 17 — card BE-17A (docs/PHASE_17_SAFETY.md §1): `DELETE /assets/:id` archives, it never deletes.
 *
 * It talks to a RUNNING server (BASE_URL) and also uses Prisma directly (DATABASE_URL) to prove the row, its
 * photos and its history survive, so BOTH must point at the same throw-away, freshly seeded database — never at
 * the dev server behind :4000 or handovers_dev:
 *
 *   createdb p17_archive
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p17_archive?schema=public' npx prisma migrate deploy
 *   DATABASE_URL='…same…' npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3017 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3017 node --test tests/phase17.archive.test.js
 *
 * The fixtures are created through the API (one throw-away category per test, unique names) and removed in the
 * final hook — files included — so the file can be run twice against the same scratch database.
 *
 * "Not in the default list" (the card) is asserted on the inventory list the app works from — `status=AVAILABLE`,
 * the filter the assign screens use. The unfiltered `GET /assets` keeps showing DISPOSED rows on purpose:
 * tests/phase9.assets.test.js pins that contract (a disposed asset is still listable), and Phase 17 does not
 * change the list endpoint.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase17.archive.test.js needs BASE_URL (your own server, e.g. http://localhost:3017)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase17.archive.test.js needs DATABASE_URL (the same scratch DB that server uses)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to archive fixtures on handovers_dev — use a scratch database');

const prisma = require('../src/db');

// The server resolves the default './uploads' against its own cwd (server/), which is where this file runs from.
const UPLOAD_ROOT = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/* ───────────────────────────── tiny API client (same shape as the other phase tests) ───────────────────────────── */

const PW = { admin: 'Admin#12345' };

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
  async req(method, path, { body, form } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: form ?? (body ? JSON.stringify(body) : undefined) });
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

/* ───────────────────────────── fixtures ───────────────────────────── */

const NAME_PREFIX = 'P17A ';
const RUN = `${Date.now().toString(36)}${process.pid.toString(36).slice(-3)}`;
const made = { assets: [], assignments: [], categories: [] };

let ayse;
let adminUser;

/** A category of this run's own, so the purge test can scope a preview to exactly its own asset. */
async function newCategory(label) {
  const a = await as('admin');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const codePrefix = `Q${Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')}`;
    const r = await a.req('POST', '/asset-categories', { body: { name: `${NAME_PREFIX}${label} ${RUN}`, kind: 'physical', codePrefix } });
    if (r.status === 201) {
      made.categories.push(r.body.data.id);
      return r.body.data;
    }
    assert.equal(r.status, 409, `create category ${label}: ${JSON.stringify(r.body)}`); // a taken random prefix — retry
  }
  throw new Error(`could not allocate a code prefix for ${label}`);
}

async function newAsset(category, label, extra = {}) {
  const a = await as('admin');
  const r = await a.req('POST', '/assets', {
    body: { categoryId: category.id, name: `${NAME_PREFIX}${label} ${RUN}`, condition: 'GOOD', status: 'AVAILABLE', ...extra },
  });
  assert.equal(r.status, 201, `create ${label}: ${JSON.stringify(r.body)}`);
  made.assets.push(r.body.data.id);
  return r.body.data;
}

/** A gallery photo through the real upload endpoint; returns the Photo row id. */
async function uploadPhoto(assetId) {
  const a = await as('admin');
  const form = new FormData();
  form.append('type', 'GENERAL');
  form.append('photos', new Blob([PNG], { type: 'image/png' }), `p17-${RUN}.png`);
  const r = await a.req('POST', `/assets/${assetId}/photos`, { form });
  assert.equal(r.status, 201, `upload photo: ${JSON.stringify(r.body)}`);
  return r.body.data[0].id;
}

async function assign(asset, employeeId) {
  const a = await as('admin');
  const r = await a.req('POST', '/assignments/generic', {
    body: { type: 'LAPTOP', employeeId, assetId: asset.id, conditionAtHandover: asset.condition },
  });
  assert.equal(r.status, 201, `assign: ${JSON.stringify(r.body)}`);
  made.assignments.push(r.body.data.id);
  return r.body.data;
}

async function giveBack(assignment) {
  const a = await as('admin');
  const r = await a.req('POST', `/assignments/${assignment.id}/return`, { body: { returnCondition: 'GOOD' } });
  assert.equal(r.status, 200, `return ${assignment.assignmentCode}: ${JSON.stringify(r.body)}`);
  return r.body.data;
}

async function listAssets(query) {
  const a = await as('admin');
  const r = await a.req('GET', `/assets?${new URLSearchParams({ pageSize: '100', ...query })}`);
  assert.equal(r.status, 200, `GET /assets?${JSON.stringify(query)}: ${JSON.stringify(r.body)}`);
  return r.body;
}

const assetRow = (id) =>
  prisma.asset.findUnique({ where: { id }, select: { code: true, name: true, status: true, condition: true, currentHolderEmployeeId: true, roomId: true } });

const auditsOf = (id) => prisma.auditLog.findMany({ where: { targetType: 'Asset', targetId: id }, select: { action: true, meta: true } });

const absPath = (rel) => path.resolve(UPLOAD_ROOT, rel);

before(async () => {
  adminUser = await prisma.user.findUnique({ where: { username: 'admin' } });
  ayse = await prisma.employee.findFirst({ where: { fullName: 'Ayse Celik' } });
  assert.ok(adminUser, 'the seed is loaded (admin user)');
  assert.ok(ayse, 'the seed is loaded (Ayse Celik, no room)');
});

after(async () => {
  const a = await as('admin');
  // Return whatever a failed test may have left active (a 409 on an already-returned one is fine).
  for (const id of made.assignments) await a.req('POST', `/assignments/${id}/return`, { body: { returnCondition: 'GOOD' } });

  const assets = await prisma.asset.findMany({ where: { name: { startsWith: NAME_PREFIX } }, select: { id: true } });
  const assetIds = assets.map((x) => x.id);
  if (assetIds.length) {
    const photos = await prisma.photo.findMany({ where: { assetId: { in: assetIds } }, select: { id: true, path: true } });
    for (const p of photos) await fs.promises.rm(absPath(p.path), { force: true });
    if (photos.length) await prisma.photo.deleteMany({ where: { id: { in: photos.map((p) => p.id) } } });

    const assignments = await prisma.assignment.findMany({ where: { items: { some: { assetId: { in: assetIds } } } }, select: { id: true } });
    const assignmentIds = assignments.map((x) => x.id);
    if (assignmentIds.length) {
      await prisma.assignmentTimelineEntry.deleteMany({ where: { OR: [{ assignmentId: { in: assignmentIds } }, { assetId: { in: assetIds } }] } });
      await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: assignmentIds } } });
      await prisma.assignment.deleteMany({ where: { id: { in: assignmentIds } } });
    }
    await prisma.auditLog.deleteMany({ where: { targetType: 'Asset', targetId: { in: assetIds } } });
    await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
  }
  await prisma.assetCategory.deleteMany({ where: { name: { startsWith: NAME_PREFIX } } });
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. a fresh asset ───────────────────────────── */

test('a fresh asset is archived, never deleted: 200 archived, row + photo file survive, gone from the inventory list', async () => {
  const a = await as('admin');
  const cat = await newCategory('fresh');
  const asset = await newAsset(cat, 'fresh asset');
  const photoId = await uploadPhoto(asset.id);

  const photo = await prisma.photo.findUnique({ where: { id: photoId }, select: { path: true } });
  assert.ok(photo, 'the photo row exists after the upload');
  assert.ok(fs.existsSync(absPath(photo.path)), 'the uploaded file is on disk before the archive');

  const res = await a.req('DELETE', `/assets/${asset.id}`);
  assert.equal(res.status, 200, `DELETE /assets/:id → ${res.status} ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body.data, { id: asset.id, archived: true, softDeleted: true, status: 'DISPOSED' });

  // The row is still in the database — archived, holder cleared, its other fields untouched.
  const row = await assetRow(asset.id);
  assert.ok(row, 'the asset row was NOT deleted');
  assert.equal(row.status, 'DISPOSED');
  assert.equal(row.condition, 'DISPOSED');
  assert.equal(row.currentHolderEmployeeId, null);
  assert.equal(row.roomId, asset.roomId, 'archiving does not move the asset out of its room');

  // Photos and their files are kept.
  assert.ok(await prisma.photo.findUnique({ where: { id: photoId } }), 'the photo row was kept');
  assert.ok(fs.existsSync(absPath(photo.path)), 'the photo file is still on disk');
  const served = await fetch(`${BASE}/api/v1/photos/${photoId}/file`, { headers: { Cookie: a.cookieHeader() } });
  assert.equal(served.status, 200, 'the photo is still served');

  // The archive is one audit row under the new action — and there is no hard-delete / dispose row for it.
  const audits = await auditsOf(asset.id);
  assert.ok(audits.some((x) => x.action === 'asset.archive' && x.meta?.code === asset.code), 'an asset.archive audit row');
  assert.ok(!audits.some((x) => x.action === 'asset.delete' || x.action === 'asset.dispose'), 'no asset.delete / asset.dispose audit row');

  // It left the inventory list (the AVAILABLE filter the assign screens work from) and is still under Disposed.
  const available = await listAssets({ q: asset.name, status: 'AVAILABLE' });
  assert.equal(available.meta.total, 0, 'an archived asset is not in the AVAILABLE list');
  const disposed = await listAssets({ q: asset.name, status: 'DISPOSED' });
  assert.equal(disposed.meta.total, 1, 'the archived asset is still listable under DISPOSED');
  assert.equal(disposed.data[0].id, asset.id);

  // The detail page still opens it, with the condition edit recorded (source 'manual', like PATCH condition).
  const detail = await a.req('GET', `/assets/${asset.id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.data.condition, 'DISPOSED');
  assert.equal(detail.body.data.photos.length, 1);
  assert.deepEqual({ ...detail.body.data.lastConditionCheck, at: undefined }, { condition: 'DISPOSED', at: undefined, source: 'manual', assignmentCode: null });
});

/* ───────────────────────────── 2. an asset with handover history ───────────────────────────── */

test('an asset with handover history archives the same way: assignment + timeline rows and the history endpoint keep reading', async () => {
  const a = await as('admin');
  const cat = await newCategory('history');
  const asset = await newAsset(cat, 'with history');

  const assignment = await assign(asset, ayse.id);
  await giveBack(assignment);

  const timelineBefore = await prisma.assignmentTimelineEntry.count({ where: { assetId: asset.id } });
  assert.ok(timelineBefore > 0, 'the handover/return flow wrote timeline entries');

  // A stale holder (an imported row can carry one without an active item) must be cleared by the archive.
  await prisma.asset.update({ where: { id: asset.id }, data: { currentHolderEmployeeId: ayse.id } });

  const res = await a.req('DELETE', `/assets/${asset.id}`);
  assert.equal(res.status, 200, `DELETE /assets/:id → ${res.status} ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body.data, { id: asset.id, archived: true, softDeleted: true, status: 'DISPOSED' });

  const row = await assetRow(asset.id);
  assert.ok(row, 'the asset row was NOT deleted');
  assert.equal(row.status, 'DISPOSED');
  assert.equal(row.condition, 'DISPOSED');
  assert.equal(row.currentHolderEmployeeId, null);

  // The history rows are all still there — assignment, its item and the timeline entries.
  assert.ok(await prisma.assignment.findUnique({ where: { id: assignment.id } }), 'the assignment row was kept');
  assert.equal(await prisma.assignmentItem.count({ where: { assetId: asset.id } }), 1, 'the assignment item was kept');
  assert.equal(await prisma.assignmentTimelineEntry.count({ where: { assetId: asset.id } }), timelineBefore, 'the timeline entries were kept');

  // …and the asset's history endpoint still reads them (not 404, one row: this asset's handover).
  const history = await a.req('GET', `/assets/${asset.id}/handover-history`);
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.equal(history.body.data.rows.length, 1);
  assert.equal(history.body.data.rows[0].assignmentCode, assignment.assignmentCode);

  const audits = await auditsOf(asset.id);
  assert.ok(audits.some((x) => x.action === 'asset.archive'), 'an asset.archive audit row');
  assert.ok(!audits.some((x) => x.action === 'asset.delete' || x.action === 'asset.dispose'), 'no hard-delete / dispose row');

  const available = await listAssets({ q: asset.name, status: 'AVAILABLE' });
  assert.equal(available.meta.total, 0, 'an archived asset is not in the AVAILABLE list');
  const disposed = await listAssets({ q: asset.name, status: 'DISPOSED' });
  assert.equal(disposed.meta.total, 1, 'still listable under DISPOSED');
});

/* ───────────────────────────── 3. an active assignment is still refused ───────────────────────────── */

test('an actively assigned asset is refused with the existing 409 and nothing changes', async () => {
  const a = await as('admin');
  const cat = await newCategory('active');
  const asset = await newAsset(cat, 'actively assigned');
  const assignment = await assign(asset, ayse.id);

  const res = await a.req('DELETE', `/assets/${asset.id}`);
  assert.equal(res.status, 409, `DELETE /assets/:id → ${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.error.key, 'assetAssignedReturnFirst');

  const row = await assetRow(asset.id);
  assert.equal(row.status, 'ASSIGNED', 'the asset is still held');
  assert.equal(row.condition, 'GOOD', 'the archive did not run');
  assert.equal(row.currentHolderEmployeeId, ayse.id);
  assert.ok(!(await auditsOf(asset.id)).some((x) => x.action === 'asset.archive'), 'no archive audit row');

  // Returned, the very same asset archives — the refusal was about the active assignment only.
  await giveBack(assignment);
  const second = await a.req('DELETE', `/assets/${asset.id}`);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.data.archived, true);
  assert.equal((await assetRow(asset.id)).status, 'DISPOSED');
});

/* ───────────────────────────── 4. the cleanup screen can still destroy it ───────────────────────────── */

test('the cleanup purge still hard-deletes an archived asset (preview + typed DELETE)', async () => {
  const a = await as('admin');
  const cat = await newCategory('purge');
  const asset = await newAsset(cat, 'to purge');

  assert.equal((await a.req('DELETE', `/assets/${asset.id}`)).status, 200);
  assert.ok(await assetRow(asset.id), 'archived, the row is there');

  const filter = { status: ['DISPOSED'], categoryId: cat.id };
  const preview = await a.req('POST', '/admin/purge/preview', { body: { entity: 'assets', filter } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.data.willDelete, 1, JSON.stringify(preview.body.data));
  assert.equal(preview.body.data.blockedTotal, 0, JSON.stringify(preview.body.data.blocked));
  assert.deepEqual(preview.body.data.sample, [`${asset.code} — ${asset.name}`]);

  const applied = await a.req('POST', '/admin/purge/apply', { body: { entity: 'assets', filter, confirm: 'DELETE' } });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.deleted, 1);

  assert.equal(await prisma.asset.findUnique({ where: { id: asset.id } }), null, 'the purge really deleted the archived row');
  assert.equal((await listAssets({ q: asset.name })).meta.total, 0);
});
