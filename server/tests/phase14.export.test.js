'use strict';
/**
 * Phase 14 — card BE-B1 (docs/PHASE_14_BACKUP_IMPORT.md §A): POST /backup/export, the encrypted .hvsbackup file.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL); the counts of the full export are checked against the
 * scratch database through Prisma. Point it at your own server + scratch database, never at the dev server
 * behind :4000 or at handovers_dev — it creates rooms, employees, assets, an account, assignments and photos:
 *
 *   node /path/to/mkdb.js p14_export          # or `createdb p14_export` where psql exists
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p14_export?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3114 node src/server.js
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3114 node --test tests/phase14.export.test.js
 *
 * The runner must share the server's UPLOAD_DIR (default ./uploads) — one test deletes a stored photo file to
 * prove a missing photo is counted, not fatal.
 *
 * The decryption and the ZIP reader below are written out independently of src/services/backup.service.js:
 * the test has to prove the byte layout the owner's file really has, not mirror the module's own helpers.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase14.export.test.js needs BASE_URL (your own server, e.g. http://localhost:3114)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase14.export.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to run against handovers_dev — use a scratch database');

const prisma = require('../src/db');
const UPLOAD_ROOT = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));

/* ───────────────────────── the format, read independently ───────────────────────── */

/** "HVB1" | salt(16) | iv(12) | ciphertext | tag(16), key = scrypt(passphrase, salt, 32). */
function decryptHvs(buf, passphrase) {
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'HVB1', 'magic bytes');
  const salt = buf.subarray(4, 20);
  const iv = buf.subarray(20, 32);
  const tag = buf.subarray(buf.length - 16);
  const body = buf.subarray(32, buf.length - 16);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/** Minimal ZIP reader: end-of-central-directory, then one pass over the central directory. */
function readZip(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  assert.ok(end >= 0, 'ZIP end-of-central-directory record');
  const count = buf.readUInt16LE(end + 10);
  let ptr = buf.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, 'central directory signature');
    const method = buf.readUInt16LE(ptr + 10);
    const crc = buf.readUInt32LE(ptr + 16);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const size = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, `local header of ${name}`);
    const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(start, start + compressedSize);
    const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
    assert.equal(data.length, size, `${name} uncompressed size`);
    assert.equal(crc32(data), crc, `${name} CRC`);
    entries.push({ name, data });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/* ───────────────────────── tiny API client (JSON, binary, multipart) ───────────────────────── */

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
  absorb(res) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies[pair.slice(0, i)] = v;
      else delete this.cookies[pair.slice(0, i)];
    }
  }
  async req(method, url, { body } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}/api/v1${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    this.absorb(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  async binary(method, url, body) {
    const res = await fetch(`${BASE}/api/v1${url}`, {
      method,
      headers: { Cookie: this.cookieHeader(), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    this.absorb(res);
    return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  }
  async upload(url, bytes, type = 'GENERAL') {
    const form = new FormData();
    form.append('type', type);
    form.append('photos', new Blob([bytes], { type: 'image/png' }), 'p14.png');
    const res = await fetch(`${BASE}/api/v1${url}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: form });
    this.absorb(res);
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

/* ───────────────────────── fixtures ───────────────────────── */

const RUN = Date.now().toString(36);
const PASSPHRASE = `P14 export ${RUN}!`;
const made = { rooms: [], employees: [], assets: [], accounts: [], assignments: [] };
const f = {}; // the fixture ids

/** A file that starts like a PNG (the upload service sniffs magic bytes) but carries our run tag. */
const pngBytes = (label) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`P14 ${RUN} ${label}`, 'utf8')]);

async function post(url, body, bucket) {
  const a = await as('admin');
  const r = await a.req('POST', url, { body });
  assert.equal(r.status, 201, `POST ${url} → ${r.status} ${JSON.stringify(r.body)}`);
  if (bucket) bucket.push(r.body.data.id);
  return r.body.data;
}

before(async () => {
  const a = await as('admin');
  const depts = (await a.req('GET', '/departments')).body.data;
  const cats = (await a.req('GET', '/asset-categories?includeInactive=true')).body.flat;
  const dept = depts.find((d) => d.name === 'Banko') ?? depts[0];
  const laptops = cats.find((c) => c.name === 'Laptops');
  assert.ok(laptops, 'seed category Laptops');

  const roomA = await post('/rooms', { code: `P14A-${RUN}` }, made.rooms);
  const roomB = await post('/rooms', { code: `P14B-${RUN}` }, made.rooms);
  const empA1 = await post('/employees', { fullName: `P14A ${RUN} Employee One`, departmentTeamId: dept.id, roomId: roomA.id }, made.employees);
  const empA2 = await post('/employees', { fullName: `P14A ${RUN} Employee Two`, departmentTeamId: dept.id, roomId: roomA.id }, made.employees);
  const empB1 = await post('/employees', { fullName: `P14B ${RUN} Employee Three`, departmentTeamId: dept.id, roomId: roomB.id }, made.employees);
  const assetA1 = await post('/assets', {
    categoryId: laptops.id,
    name: `P14A ${RUN} laptop one`,
    roomId: roomA.id,
    serialNumber: `SN-A1-${RUN}`,
    customFields: { model: `Model ${RUN}` },
  }, made.assets);
  const assetA2 = await post('/assets', { categoryId: laptops.id, name: `P14A ${RUN} laptop two`, roomId: roomA.id, serialNumber: `SN-A2-${RUN}` }, made.assets);
  const assetB1 = await post('/assets', { categoryId: laptops.id, name: `P14B ${RUN} laptop three`, roomId: roomB.id, serialNumber: `SN-B1-${RUN}` }, made.assets);
  const account = await post('/accounts', {
    kind: 'GMAIL',
    identifier: `p14-${RUN}@example.com`,
    email: `p14-${RUN}@example.com`,
    password: 'Account#12345',
    assetId: assetA2.id,
  }, made.accounts);

  // An ACTIVE assignment in room A (employee + asset) — the generic endpoint creates and activates in one go
  // (POST /assignments only makes a DRAFT and is not needed here) …
  const draft = await post('/assignments/generic', { type: 'LAPTOP', employeeId: empA1.id, assetId: assetA1.id, notes: `P14 ${RUN}` }, made.assignments);
  // … and one in room B, which a room-A export must not contain.
  const draftB = await post('/assignments/generic', { type: 'LAPTOP', employeeId: empB1.id, assetId: assetB1.id }, made.assignments);

  // One photo on the asset, one on the assignment.
  const photoAsset = (await a.upload(`/assets/${assetA1.id}/photos`, pngBytes('asset photo'), 'FRONT')).body.data[0];
  const photoAssignment = (await a.upload(`/assignments/${draft.id}/photos`, pngBytes('assignment photo'), 'CONDITION')).body.data[0];
  assert.ok(photoAsset?.id && photoAssignment?.id, 'photo rows');

  Object.assign(f, {
    dept,
    laptops,
    roomA,
    roomB,
    empA1,
    empA2,
    empB1,
    assetA1,
    assetA2,
    assetB1,
    account,
    assignmentA: draft,
    assignmentB: draftB,
    photoAsset,
    photoAssignment,
  });
});

after(async () => {
  const a = await as('admin');
  for (const id of made.assignments) await a.req('POST', `/assignments/${id}/return`, { body: { returnCondition: 'GOOD' } }); // 409 once returned — fine
  for (const id of made.accounts) await a.req('DELETE', `/accounts/${id}`);
  // The assignment photo is not removed by the asset delete (only the asset's own gallery is) — clean it up here.
  const photo = await prisma.photo.findFirst({ where: { assignmentId: f.assignmentA?.id } }).catch(() => null);
  if (photo) await fs.promises.unlink(path.resolve(UPLOAD_ROOT, photo.path)).catch(() => {});
  for (const id of made.assets) await a.req('DELETE', `/assets/${id}`);
  for (const id of made.employees) await a.req('DELETE', `/employees/${id}`); // users cannot be deleted; employees are soft-deleted (LEFT)
  for (const id of made.rooms) await a.req('DELETE', `/rooms/${id}`); // 409 while the soft-deleted employees still sit there — fine
  await prisma.$disconnect();
});

/* ───────────────────────── helpers ───────────────────────── */

const selectScope = { roomIds: () => ({ roomIds: [f.roomA.id] }) };
let exportCount = 0;

/** POST /backup/export as admin; returns { status, headers, buffer, zip, manifest, data }. */
async function exportBackup(body) {
  const a = await as('admin');
  const r = await a.binary('POST', '/backup/export', { passphrase: PASSPHRASE, ...body });
  exportCount += 1;
  const result = { ...r, zip: null, manifest: null, data: null };
  if (r.status === 200) {
    result.zip = decryptHvs(r.buffer, PASSPHRASE);
    const entries = readZip(result.zip);
    result.manifest = JSON.parse(entries.find((e) => e.name === 'manifest.json').data.toString('utf8'));
    result.data = JSON.parse(entries.find((e) => e.name === 'data.json').data.toString('utf8'));
    result.entries = entries;
  }
  return result;
}

const ids = (rows) => rows.map((r) => r.id).sort();
const fail = (r) => `status ${r.status}: ${r.buffer.slice(0, 400).toString('utf8')}`;
const countOf = (rows) => rows.length;

/** Every exported foreign key resolves inside the file (User ids aside — users are never exported). */
function assertSelfContained(data) {
  const has = {};
  for (const key of Object.keys(data)) has[key] = new Set(data[key].map((r) => r.id));
  const check = (bucket, id, label) => assert.ok(has[bucket].has(id), `${label} ${id} is not in the file's ${bucket}`);
  for (const row of data.employees) {
    check('departments', row.departmentTeamId, 'employee.departmentTeamId');
    if (row.roomId) check('rooms', row.roomId, 'employee.roomId');
  }
  for (const row of data.rooms) if (row.managerEmployeeId) check('employees', row.managerEmployeeId, 'room.managerEmployeeId');
  for (const row of data.departments) if (row.parentId) check('departments', row.parentId, 'department.parentId');
  for (const row of data.categories) if (row.parentId) check('categories', row.parentId, 'category.parentId');
  for (const row of data.categoryFields) check('categories', row.categoryId, 'categoryField.categoryId');
  for (const row of data.assets) {
    check('categories', row.categoryId, 'asset.categoryId');
    if (row.roomId) check('rooms', row.roomId, 'asset.roomId');
    if (row.currentHolderEmployeeId) check('employees', row.currentHolderEmployeeId, 'asset.currentHolderEmployeeId');
  }
  for (const row of data.customValues) {
    check('assets', row.assetId, 'customValue.assetId');
    check('categoryFields', row.fieldId, 'customValue.fieldId');
  }
  for (const row of data.phoneDetails) check('assets', row.assetId, 'phoneDetail.assetId');
  for (const row of data.accounts) {
    if (row.assetId) check('assets', row.assetId, 'account.assetId');
    if (row.currentAssignmentId) check('assignments', row.currentAssignmentId, 'account.currentAssignmentId');
  }
  for (const row of data.assignments) {
    check('employees', row.employeeId, 'assignment.employeeId');
    check('assets', row.assetId, 'assignment.assetId');
    if (row.workIdentityId) check('workIdentities', row.workIdentityId, 'assignment.workIdentityId');
  }
  for (const row of data.assignmentItems) {
    check('assignments', row.assignmentId, 'assignmentItem.assignmentId');
    check('assets', row.assetId, 'assignmentItem.assetId');
  }
  for (const row of data.phoneAssignmentDetails) {
    check('assignments', row.assignmentId, 'phoneAssignmentDetail.assignmentId');
    for (const key of ['sim1AssetId', 'sim2AssetId', 'chargerCableAssetId', 'chargerAdapterAssetId']) {
      if (row[key]) check('assets', row[key], `phoneAssignmentDetail.${key}`);
    }
    if (row.bitrixAccountId) check('accounts', row.bitrixAccountId, 'phoneAssignmentDetail.bitrixAccountId');
  }
  for (const row of data.returnRecords) {
    check('assignments', row.assignmentId, 'returnRecord.assignmentId');
    if (row.returnedById) assert.ok(row.returnedById, 'returnedById is kept as an id (users are never exported)');
  }
  for (const row of data.comparisonFields) check('returnRecords', row.returnRecordId, 'comparisonField.returnRecordId');
  for (const row of data.timelineEntries) {
    check('assignments', row.assignmentId, 'timelineEntry.assignmentId');
    check('assets', row.assetId, 'timelineEntry.assetId');
    check('employees', row.employeeId, 'timelineEntry.employeeId');
    if (row.workIdentityId) check('workIdentities', row.workIdentityId, 'timelineEntry.workIdentityId');
  }
  for (const row of data.photos) {
    if (row.assetId) check('assets', row.assetId, 'photo.assetId');
    if (row.assignmentId) check('assignments', row.assignmentId, 'photo.assignmentId');
    if (row.accountId) check('accounts', row.accountId, 'photo.accountId');
  }
}

/* ───────────────────────── the file ───────────────────────── */

test('export streams an encrypted file that decrypts back to a valid ZIP (manifest + data + photos)', async () => {
  const r = await exportBackup({ includePhotos: true, includePasswords: true, scope: { all: true } });
  assert.equal(r.status, 200, fail(r));
  assert.match(r.headers.get('content-type') ?? '', /application\/octet-stream/);
  assert.match(
    r.headers.get('content-disposition') ?? '',
    /^attachment; filename="handovers-\d{4}-\d{2}-\d{2}\.hvsbackup"$/,
    'Content-Disposition carries the dated .hvsbackup filename',
  );
  assert.equal(Number(r.headers.get('content-length')), r.buffer.length, 'Content-Length matches the streamed body');
  // 4 magic + 16 salt + 12 iv + ciphertext + 16 tag
  assert.equal(r.buffer.length, r.zip.length + 4 + 16 + 12 + 16);

  const names = r.entries.map((e) => e.name);
  assert.ok(names.includes('manifest.json'), 'manifest.json in the ZIP');
  assert.ok(names.includes('data.json'), 'data.json in the ZIP');
  assert.equal(r.manifest.format, 1);
  assert.equal(r.manifest.app, 'handovers-sys');
  assert.match(r.manifest.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(r.manifest.scope, { all: true });
  assert.equal(r.manifest.includesPhotos, true);
  assert.equal(r.manifest.includesPasswords, true);
  for (const key of ['departments', 'rooms', 'categories', 'employees', 'assets', 'assignments', 'photos']) {
    assert.equal(r.manifest.counts[key], countOf(r.data[key]), `manifest.counts.${key} = data.json length`);
  }
  assert.ok(!('users' in r.data), 'no User rows in the file');
  assert.ok(!JSON.stringify(r.data).includes('passwordHash'), 'no password hash anywhere in data.json');
  assertSelfContained(r.data);
});

/* ───────────────────────── the scope ───────────────────────── */

test('a room-scoped export contains that room’s records and everything they reference — nothing else', async () => {
  const r = await exportBackup({ includePhotos: true, includePasswords: true, scope: selectScope.roomIds() });
  assert.equal(r.status, 200, fail(r));
  const d = r.data;
  const c = r.manifest.counts;

  assert.deepEqual(d.rooms.map((x) => x.code), [f.roomA.code]);
  assert.deepEqual(ids(d.employees), [f.empA1.id, f.empA2.id].sort());
  assert.deepEqual(ids(d.assets), [f.assetA1.id, f.assetA2.id].sort());
  assert.deepEqual(d.assignments.map((a) => a.assignmentCode), [f.assignmentA.assignmentCode]);
  assert.deepEqual(ids(d.accounts), [f.account.id]);
  assert.deepEqual(ids(d.categories), [f.laptops.id]);
  assert.deepEqual(ids(d.departments), [f.dept.id]);
  assert.deepEqual(ids(d.photos), [f.photoAsset.id, f.photoAssignment.id].sort());
  assertSelfContained(d);

  // The other room's world is absent, not just its assignments.
  for (const [bucket, id] of [
    ['rooms', f.roomB.id],
    ['employees', f.empB1.id],
    ['assets', f.assetB1.id],
    ['assignments', f.assignmentB.id],
  ]) {
    assert.ok(!d[bucket].some((row) => row.id === id), `${bucket} must not contain the out-of-scope record`);
  }

  // Counts are exactly what the database holds for this scope.
  assert.equal(c.rooms, 1);
  assert.equal(c.employees, 2);
  assert.equal(c.assets, 2);
  assert.equal(c.assignments, 1);
  assert.equal(c.accounts, 1);
  assert.equal(c.categories, 1);
  assert.equal(c.departments, 1);
  assert.equal(c.customValues, 1);
  assert.equal(c.phoneDetails, 0);
  assert.equal(c.phoneAssignmentDetails, 0);
  assert.equal(c.returnRecords, 0);
  assert.equal(c.comparisonFields, 0);
  assert.equal(c.photos, 2);
  assert.equal(c.categoryFields, await prisma.assetCategoryField.count({ where: { categoryId: f.laptops.id } }));
  assert.equal(c.assignmentItems, await prisma.assignmentItem.count({ where: { assignmentId: f.assignmentA.id } }));
  assert.equal(c.timelineEntries, await prisma.assignmentTimelineEntry.count({ where: { assignmentId: f.assignmentA.id } }));
  for (const key of Object.keys(d)) assert.equal(c[key], countOf(d[key]), `counts.${key} = data length`);
});

test('an assignment-scoped export drags in its employee, assets and accounts it uses', async () => {
  const r = await exportBackup({ includePhotos: false, includePasswords: false, scope: { assignmentIds: [f.assignmentA.id] } });
  assert.equal(r.status, 200, fail(r));
  const d = r.data;
  assert.deepEqual(d.assignments.map((a) => a.id), [f.assignmentA.id]);
  assert.deepEqual(ids(d.employees), [f.empA1.id]);
  assert.deepEqual(ids(d.assets), [f.assetA1.id]);
  assert.deepEqual(ids(d.rooms), [f.roomA.id]);
  assert.deepEqual(ids(d.departments), [f.dept.id]);
  assert.deepEqual(d.accounts, []); // the account hangs off assetA2, which this assignment does not use
  assert.deepEqual(ids(d.photos), [f.photoAsset.id, f.photoAssignment.id].sort());
  assertSelfContained(d);
  assert.equal(r.manifest.counts.photoFiles, 0, 'no photo files without includePhotos');
});

/* ───────────────────────── counts against the database ───────────────────────── */

test('a full export’s manifest counts match the database, table by table', async () => {
  const r = await exportBackup({ includePhotos: true, includePasswords: true, scope: { all: true } });
  assert.equal(r.status, 200, fail(r));
  assert.equal(r.manifest.includesPhotos, true);
  assert.equal(r.manifest.includesPasswords, true);

  const expected = {
    departments: await prisma.departmentTeam.count(),
    rooms: await prisma.room.count(),
    categories: await prisma.assetCategory.count(),
    categoryFields: await prisma.assetCategoryField.count(),
    employees: await prisma.employee.count(),
    accounts: await prisma.account.count(),
    workIdentities: await prisma.workIdentity.count(),
    assets: await prisma.asset.count(),
    customValues: await prisma.assetCustomFieldValue.count(),
    phoneDetails: await prisma.phoneDetail.count(),
    phoneAssignmentDetails: await prisma.phoneAssignmentDetail.count(),
    assignments: await prisma.assignment.count(),
    assignmentItems: await prisma.assignmentItem.count(),
    returnRecords: await prisma.returnRecord.count(),
    comparisonFields: await prisma.returnComparisonField.count(),
    timelineEntries: await prisma.assignmentTimelineEntry.count(),
    photos: await prisma.photo.count(),
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(r.manifest.counts[key], value, `manifest.counts.${key} vs database`);
    assert.equal(countOf(r.data[key]), value, `data.json ${key} rows vs database`);
  }
  // Every photo row whose file is on disk is in the ZIP; every row whose file is gone is counted, not fatal.
  const photoRows = await prisma.photo.findMany({ select: { path: true } });
  const onDisk = photoRows.filter((row) => fs.existsSync(path.resolve(UPLOAD_ROOT, row.path))).length;
  assert.equal(r.manifest.counts.photoFiles, onDisk);
  assert.equal(r.manifest.counts.missingPhotos, photoRows.length - onDisk);
  assert.equal(r.entries.filter((e) => e.name.startsWith('photos/')).length, onDisk);

  // Account passwords travel only because includePasswords is on; they are the stored ciphertext, not plaintext.
  assert.ok(r.data.accounts.length > 0);
  for (const account of r.data.accounts) assert.match(account.passwordEnc, /^v1:/);

  assertSelfContained(r.data);
});

test('two exports of the same data are byte-identical after decrypt (only manifest.exportedAt moves)', async () => {
  const body = { includePhotos: true, includePasswords: true, scope: selectScope.roomIds() };
  const first = await exportBackup(body);
  const second = await exportBackup(body);
  assert.equal(first.status, 200, fail(first));
  assert.equal(second.status, 200, fail(second));
  const payload = (r) => readZip(r.zip);
  const a = payload(first);
  const b = payload(second);
  assert.deepEqual(a.map((e) => e.name), b.map((e) => e.name), 'same ZIP entry names, same order');
  for (const entry of a) {
    const twin = b.find((e) => e.name === entry.name);
    if (entry.name === 'manifest.json') {
      const m1 = JSON.parse(entry.data.toString('utf8'));
      const m2 = JSON.parse(twin.data.toString('utf8'));
      delete m1.exportedAt;
      delete m2.exportedAt;
      assert.deepEqual(m1, m2, 'manifest without exportedAt');
      continue;
    }
    assert.ok(entry.data.equals(twin.data), `${entry.name} is byte-identical`);
  }
});

/* ───────────────────────── photos ───────────────────────── */

test('photo files are in the ZIP only when includePhotos is on', async () => {
  const withPhotos = await exportBackup({ includePhotos: true, includePasswords: false, scope: selectScope.roomIds() });
  assert.equal(withPhotos.status, 200, fail(withPhotos));
  const entries = withPhotos.entries.filter((e) => e.name.startsWith('photos/'));
  assert.equal(entries.length, 2);
  const stored = new Map();
  for (const id of [f.photoAsset.id, f.photoAssignment.id]) {
    const row = await prisma.photo.findUnique({ where: { id } });
    stored.set(`photos/${id}.${path.extname(row.path).slice(1)}`, await fs.promises.readFile(path.resolve(UPLOAD_ROOT, row.path)));
  }
  for (const entry of entries) assert.ok(entry.data.equals(stored.get(entry.name)), `${entry.name} is the stored file, byte for byte`);

  const withoutPhotos = await exportBackup({ includePhotos: false, includePasswords: false, scope: selectScope.roomIds() });
  assert.equal(withoutPhotos.status, 200, fail(withoutPhotos));
  assert.equal(withoutPhotos.entries.filter((e) => e.name.startsWith('photos/')).length, 0, 'no photo entries');
  assert.equal(withoutPhotos.manifest.counts.photoFiles, 0);
  assert.equal(withoutPhotos.manifest.counts.missingPhotos, 0);
  assert.equal(withoutPhotos.manifest.counts.photos, 2, 'the photo ROWS are still described in data.json');
  assert.equal(withoutPhotos.data.photos.length, 2);
});

test('account passwords travel only when includePasswords is on', async () => {
  const without = await exportBackup({ includePhotos: false, includePasswords: false, scope: selectScope.roomIds() });
  assert.equal(without.status, 200, fail(without));
  assert.equal(without.manifest.includesPasswords, false);
  assert.equal(without.data.accounts.length, 1, 'the account row itself is still there');
  assert.equal(without.data.accounts[0].passwordEnc, null);
  assert.equal(without.data.accounts[0].identifier, f.account.identifier);

  const withPasswords = await exportBackup({ includePhotos: false, includePasswords: true, scope: selectScope.roomIds() });
  assert.equal(withPasswords.status, 200, fail(withPasswords));
  assert.equal(withPasswords.manifest.includesPasswords, true);
  assert.match(withPasswords.data.accounts[0].passwordEnc, /^v1:/, 'the stored ciphertext, not a plaintext password');
});

/* ───────────────────────── refusals ───────────────────────── */

test('a wrong passphrase cannot decrypt the file', async () => {
  const r = await exportBackup({ includePhotos: false, includePasswords: false, scope: selectScope.roomIds() });
  assert.equal(r.status, 200, fail(r));
  assert.throws(() => decryptHvs(r.buffer, `${PASSPHRASE}x`), /unable to authenticate|bad decrypt|Unsupported state/i);
  // ...and the right one still works, so the throw above is the passphrase, not a corrupt test file.
  assert.ok(decryptHvs(r.buffer, PASSPHRASE).length > 0);
});

test('non-admin roles get 403 and anonymous callers 401', async () => {
  const leader = await as('tl.tr1');
  const forbidden = await leader.binary('POST', '/backup/export', { passphrase: PASSPHRASE, scope: { all: true } });
  assert.equal(forbidden.status, 403, forbidden.buffer.toString('utf8'));
  assert.equal(JSON.parse(forbidden.buffer.toString('utf8')).error.code, 'FORBIDDEN');

  const anonymous = new Client();
  const unauthorized = await anonymous.binary('POST', '/backup/export', { passphrase: PASSPHRASE, scope: { all: true } });
  assert.equal(unauthorized.status, 401);
});

test('the request body is validated: passphrase length, scope shape, unknown scope ids', async () => {
  const a = await as('admin');
  const short = await a.req('POST', '/backup/export', { body: { passphrase: 'short', scope: { all: true } } });
  assert.equal(short.status, 400);
  assert.equal(short.body.error.code, 'VALIDATION_ERROR');
  assert.ok(short.body.error.details.some((d) => d.path === 'passphrase'), JSON.stringify(short.body));

  const emptyScope = await a.req('POST', '/backup/export', { body: { passphrase: PASSPHRASE, scope: {} } });
  assert.equal(emptyScope.status, 400);
  assert.equal(emptyScope.body.error.code, 'VALIDATION_ERROR');

  const unknown = await a.req('POST', '/backup/export', {
    body: { passphrase: PASSPHRASE, scope: { roomIds: ['11111111-1111-4111-8111-111111111111'] } },
  });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
  assert.equal(unknown.body.error.code, 'VALIDATION_ERROR');
  assert.ok(unknown.body.error.details.some((d) => d.path === 'scope.roomIds'), JSON.stringify(unknown.body));
});

/* ───────────────────────── a missing photo file ───────────────────────── */

test('a photo file missing from disk is counted in manifest.counts.missingPhotos, not fatal', async () => {
  // Delete the asset photo's stored file (the row stays in the database).
  const row = await prisma.photo.findUnique({ where: { id: f.photoAsset.id } });
  const abs = path.resolve(UPLOAD_ROOT, row.path);
  assert.ok(abs.startsWith(`${UPLOAD_ROOT}${path.sep}`), 'the stored path stays inside UPLOAD_DIR');
  await fs.promises.unlink(abs);

  const r = await exportBackup({ includePhotos: true, includePasswords: false, scope: selectScope.roomIds() });
  assert.equal(r.status, 200, fail(r));
  assert.equal(r.manifest.counts.missingPhotos, 1);
  assert.equal(r.manifest.counts.photoFiles, 1);
  assert.equal(r.manifest.counts.photos, 2);
  assert.equal(r.entries.filter((e) => e.name.startsWith('photos/')).length, 1);
  assert.equal(r.data.photos.length, 2, 'the row is still exported so a restore knows an image is missing');
});
