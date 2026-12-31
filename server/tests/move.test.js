'use strict';
/**
 * Moving an assignment ("zimmet devri") — POST /assignments/:id/move.
 *
 * Needs a running server + the seed (BASE_URL + DATABASE_URL), same convention as the other suites:
 *   BASE_URL=http://localhost:3056 DATABASE_URL=postgresql://postgres@localhost:5432/scratch node --test tests/move.test.js
 *
 * What it proves, against a real database:
 *   1. the outgoing assignment is closed by the real return service (RETURNED + return record);
 *   2. a new ACTIVE assignment exists for the target employee with the same phone, SIM 1/2, both WhatsApp
 *      identities, Bitrix account and chargers;
 *   3. the chat counts typed in the move become the new handover's values (the baseline for the next return);
 *   4. the assets are ASSIGNED to the new employee (not left AVAILABLE, not still held by the old one);
 *   5. the handover photos were copied to the new assignment;
 *   6. moving to the same employee / to a non-employee is refused.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');

const BASE = `${process.env.BASE_URL}/api/v1`;
const prisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const stamp = Date.now().toString(36).slice(-5);
const n1 = `905${String(Date.now()).slice(-9)}`;
const n2 = `906${String(Date.now()).slice(-9)}`;

class Client {
  constructor() { this.cookies = {}; }
  async req(method, p, { body, form } = {}) {
    const headers = { Cookie: Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}${p}`, { method, headers, body: body ? JSON.stringify(body) : form });
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [pair] = sc.split(';'); const i = pair.indexOf('=');
      const v = pair.slice(i + 1); const k = pair.slice(0, i);
      if (v) this.cookies[k] = v; else delete this.cookies[k];
    }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
}

const login = async (u, p) => {
  const c = new Client();
  const r = await c.req('POST', '/auth/login', { body: { username: u, password: p } });
  assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.body)}`);
  return c;
};

async function makeAsset(catName, name) {
  const cat = await prisma.assetCategory.findFirst({ where: { name: catName } });
  assert.ok(cat, `category ${catName} exists`);
  const code = `${cat.codePrefix || 'QA'}-M${stamp}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  return prisma.asset.create({
    data: { code, name, categoryId: cat.id, condition: 'GOOD', status: 'AVAILABLE' },
  });
}

test('move: the same equipment goes to another employee, counts become the new baseline, photos follow', async () => {
  const admin = await login('admin', 'Admin#12345');

  // ── fixtures ───────────────────────────────────────────────────────────────────────────────
  const emps = await prisma.employee.findMany({ take: 2, where: { roomId: { not: null } } });
  assert.equal(emps.length, 2, 'two seeded employees');
  const [from, to] = emps;

  const phone = await makeAsset('Phones', `Move phone ${stamp}`);
  const sim1 = await makeAsset('SIM Cards', `Move sim1 ${stamp}`);
  const sim2 = await makeAsset('SIM Cards', `Move sim2 ${stamp}`);
  const cable = await makeAsset('Charger Cables', `Move cable ${stamp}`);
  const adapter = await makeAsset('Charger Adapters', `Move adapter ${stamp}`);
  const bitrix = await prisma.account.create({
    data: { kind: 'BITRIX', identifier: `movebitrix${stamp}@clinic.bitrix24.com`, isActive: true, passwordEnc: 'test-not-a-real-cipher' },
  });

  const created = await admin.req('POST', '/assignments/phone', {
    body: {
      employeeId: from.id, phoneAssetId: phone.id, condition: 'GOOD',
      sim1AssetId: sim1.id, sim1Number: n1,
      sim2AssetId: sim2.id, sim2Number: n2,
      chargerCableAssetId: cable.id, chargerAdapterAssetId: adapter.id,
      bitrixAccountId: bitrix.id,
      wa1Business: true, wa1AppVariant: 'BUSINESS', wa1ChatNormalCount: 100, wa1ChatArchivedCount: 10,
      wa2Business: false, wa2AppVariant: 'NORMAL', wa2ChatNormalCount: 200,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body).slice(0, 300));
  const oldId = created.body.data.id;

  // a handover photo on the old assignment (row only — the copy step moves rows, not files)
  const fs = require('node:fs');
  const photoDir = path.join(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'), 'assignments');
  fs.mkdirSync(photoDir, { recursive: true });
  fs.writeFileSync(path.join(photoDir, `move-${stamp}.png`), Buffer.from('89504e470d0a1a0a', 'hex'));
  await prisma.photo.create({
    data: {
      assignmentId: oldId, assetId: phone.id, type: 'FRONT', context: 'HANDOVER',
      fileName: 'front.png', path: `assignments/move-${stamp}.png`, mimeType: 'image/png', sizeBytes: 8,
    },
  });

  // ── the move ───────────────────────────────────────────────────────────────────────────────
  const moved = await admin.req('POST', `/assignments/${oldId}/move`, {
    body: {
      targetEmployeeId: to.id,
      returnCondition: 'GOOD',
      returnNotes: 'handed over to colleague',
      return: { condition: 'GOOD', wa1ChatNormalCount: 150, wa2ChatNormalCount: 260 },
    },
  });
  assert.equal(moved.status, 201, `move: ${moved.status} ${JSON.stringify(moved.body).slice(0, 400)}`);

  const res = moved.body.data;
  assert.equal(res.returned.assignmentId, oldId);
  assert.equal(res.created.employeeId, to.id);
  assert.notEqual(res.created.assignmentId, oldId);

  // 1. old assignment closed
  const oldRow = await prisma.assignment.findUnique({ where: { id: oldId }, select: { status: true } });
  assert.equal(oldRow.status, 'RETURNED');
  const record = await prisma.returnRecord.findFirst({ where: { assignmentId: oldId } });
  assert.ok(record, 'return record exists for the outgoing assignment');

  // 2. new assignment active with the same equipment
  const newRow = await prisma.assignment.findUnique({
    where: { id: res.created.assignmentId },
    include: { phoneDetail: true },
  });
  assert.equal(newRow.status, 'ACTIVE');
  assert.equal(newRow.employeeId, to.id);
  assert.equal(newRow.assetId, phone.id);
  const pd = newRow.phoneDetail;
  assert.equal(pd.sim1Number, n1);
  assert.equal(pd.sim2Number, n2);
  assert.equal(pd.bitrixAccountId, bitrix.id);
  assert.equal(pd.chargerCableAssetId, cable.id);
  assert.equal(pd.chargerAdapterAssetId, adapter.id);
  assert.equal(pd.wa1Business, true);
  assert.equal(pd.wa1AppVariant, 'BUSINESS');

  // 3. counts typed at the move are the new handover baseline
  assert.equal(pd.wa1ChatNormalCount, 150, 'WA1 normal count carried into the new handover');
  assert.equal(pd.wa2ChatNormalCount, 260, 'WA2 normal count carried into the new handover');
  assert.equal(pd.wa1ChatArchivedCount, 10, 'untouched count copied as-is');

  // 4. assets now belong to the new employee
  for (const a of [phone, sim1, sim2, cable, adapter]) {
    const row = await prisma.asset.findUnique({ where: { id: a.id }, select: { status: true, currentHolderEmployeeId: true } });
    assert.equal(row.status, 'ASSIGNED', `${a.name} is assigned again`);
    assert.equal(row.currentHolderEmployeeId, to.id, `${a.name} held by the new employee`);
  }

  // 5. photos copied
  const newPhotos = await prisma.photo.count({ where: { assignmentId: res.created.assignmentId } });
  assert.ok(newPhotos >= 1, 'the handover photo was copied to the new assignment');

  // 6. refusals
  const activeForMove = await admin.req('POST', '/assignments/phone', {
    body: { employeeId: from.id, phoneAssetId: (await makeAsset('Phones', `Move phone2 ${stamp}`)).id, condition: 'GOOD' },
  });
  assert.equal(activeForMove.status, 201);
  const sameEmp = await admin.req('POST', `/assignments/${activeForMove.body.data.id}/move`, {
    body: { targetEmployeeId: from.id, returnCondition: 'GOOD' },
  });
  assert.equal(sameEmp.status, 400, 'moving to the same employee is refused');
  const missing = await admin.req('POST', `/assignments/${activeForMove.body.data.id}/move`, {
    body: { targetEmployeeId: '00000000-0000-4000-8000-000000000000', returnCondition: 'GOOD' },
  });
  assert.equal(missing.status, 400, 'unknown employee is refused');
  const twice = await admin.req('POST', `/assignments/${oldId}/move`, {
    body: { targetEmployeeId: to.id, returnCondition: 'GOOD' },
  });
  assert.equal(twice.status, 409, 'an already-returned assignment cannot be moved again');
});

test.after(async () => { await prisma.$disconnect(); });
