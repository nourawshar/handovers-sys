'use strict';
/**
 * Phase 23 — card BE-23A (docs/PHASE_23_CODE_SEQUENCES.md §1): restore and import must advance the code counters.
 *
 * A restore keeps the codes it writes (PHN-000122, A-000134) and an Excel import can install codes nobody
 * generated (ADP-000090), but the per-prefix PostgreSQL sequences are not part of either — so the next created
 * record must be moved past the highest code the DATABASE holds, or it re-uses a code that is already printed on
 * a label (unique constraint → 500, or a silent duplicate on a sticker in a drawer).
 *
 * The suite builds a brand-new database (CREATEDB), migrates it, puts ONE admin user in it and starts a server of
 * its own, so every counter starts at 1 and the expected codes are exact. Point it at a scratch database, never at
 * the shared dev world behind :4000 / handovers_dev:
 *
 *   createdb p23_seq
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p23_seq?schema=public' \
 *   P23_PORT=3129 node --test tests/phase23.sequences.test.js
 *
 * What is covered:
 *   - restoring an EMPTY backup leaves the counters alone and creates no sequence → the first phone is PHN-000001
 *   - restoring a file that carries PHN-000122 moves the phone counter 1 → 122 → the next phone is PHN-000123
 *   - the same file applied twice does not advance the counter twice → SIM-000777, then SIM-000778
 *   - a counter never drops back to an older code in the file (the numbers come from the database)
 *   - restoring A-000134 moves the assignment counter → the next handover is A-000135
 *   - an import with an explicit Code column ADP-000090 → the next adapter is ADP-000091
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const argon2 = require('argon2');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
if (BASE && new URL(BASE).port === '4000')
  throw new Error('refusing to run next to :4000 (the shared dev server) — pick another BASE_URL / P23_PORT');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase23.sequences.test.js needs DATABASE_URL (a scratch database it may create databases from)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to run against handovers_dev — use a scratch database');

const prisma = require('../src/db');
const backup = require('../src/services/backup.service');

const SERVER_DIR = path.join(__dirname, '..');
const PORT = Number(process.env.P23_PORT || (BASE ? Number(new URL(BASE).port) + 2 : 3129));
const PW = 'Admin#12345';
const RUN = Date.now().toString(36);
const PASSPHRASE = `P23 sequences ${RUN}!`;

/* ───────────────────────── tiny API client ───────────────────────── */

class Client {
  constructor(base) {
    this.base = base;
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
  async parse(res) {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  async req(method, url, { body } = {}) {
    const headers = { Cookie: this.cookieHeader() };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.base}/api/v1${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    this.absorb(res);
    return { status: res.status, body: await this.parse(res), headers: res.headers };
  }
  /** multipart upload of a backup file + its text fields (passphrase, decisions). */
  async backupRequest(url, bytes, fields = {}) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), 'handovers.hvsbackup');
    const res = await fetch(`${this.base}/api/v1${url}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: form });
    this.absorb(res);
    return { status: res.status, body: await this.parse(res), headers: res.headers };
  }
  /** multipart upload of an .xlsx + its text fields (type, categoryId). */
  async sheetRequest(url, buffer, fields = {}) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    form.append('file', new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'import.xlsx');
    const res = await fetch(`${this.base}/api/v1${url}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: form });
    this.absorb(res);
    return { status: res.status, body: await this.parse(res), headers: res.headers };
  }
}

/* ───────────────────────── the throw-away world ───────────────────────── */

let world = null; // { name, dir, child, client, db } — set once the server is up and the admin is logged in
let worldName = null; // the database this suite created; dropped even when the setup failed half-way
let worldDir = null; // its UPLOAD_DIR
let worldChild = null; // its server process
const f = {}; // fixture ids
let imeiCounter = 0;

/** Evidence for the hand-off: `P23_REPORT=1` prints the before/after counter values and the created codes. */
function note(line) {
  if (process.env.P23_REPORT === '1') console.log(`  · ${line}`);
}
const show = (c) => (c ? `last=${c.lastUsed} is_called=${c.isCalled} next=${c.next}` : 'no sequence yet');

/** A sequence's state, or null when it does not exist yet (a fresh database, nothing generated for that prefix). */
async function counter(seq) {
  let rows;
  try {
    rows = await world.db.$queryRawUnsafe(`SELECT last_value::int AS last_value, is_called FROM "${seq}"`);
  } catch (e) {
    if (/does not exist/i.test(e.message)) return null;
    throw e;
  }
  const lastUsed = rows[0].last_value;
  const isCalled = rows[0].is_called;
  return { lastUsed, isCalled, next: isCalled ? lastUsed + 1 : lastUsed };
}

const phoneCounter = () => counter('asset_code_seq_phn');
const simCounter = () => counter('asset_code_seq_sim');
const adapterCounter = () => counter('asset_code_seq_adp');
const assignmentCounter = () => counter('assignment_code_seq');

/** An encrypted .hvsbackup with the given data.json — the same container BE-B1 writes (format 1, app handovers-sys). */
function backupFile(data) {
  const manifest = {
    format: 1,
    app: 'handovers-sys',
    exportedAt: new Date().toISOString(),
    scope: { all: true },
    includesPhotos: false,
    includesPasswords: false,
    counts: {},
  };
  const zip = backup.buildZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    { name: 'data.json', data: Buffer.from(JSON.stringify(data, null, 2), 'utf8') },
  ]);
  return backup.encryptBackup(zip, PASSPHRASE);
}

async function apply(buffer) {
  return world.client.backupRequest('/backup/apply', buffer, { passphrase: PASSPHRASE });
}

async function post(url, body) {
  const r = await world.client.req('POST', url, { body });
  assert.equal(r.status, 201, `POST ${url} → ${r.status} ${JSON.stringify(r.body).slice(0, 500)}`);
  return r.body.data;
}

/** Create a phone in the restored Phones category — the code the generator gives it is what the tests assert. */
async function createPhone(categoryId, name) {
  imeiCounter += 1;
  const imei = `35${String(Date.now()).slice(-10)}${String(imeiCounter).padStart(3, '0')}`; // 15 digits, unique per call
  return post('/assets', { categoryId, name, phone: { imei } });
}

/* ───────────────────────── setup ───────────────────────── */

before(async () => {
  const name = `p23_sequences_${RUN}_${process.pid}`;
  await prisma.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  worldName = name;
  const url = new URL(DB_URL);
  url.pathname = `/${name}`;
  const dbUrl = url.toString();
  execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: dbUrl },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 180_000,
  });

  const db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  const passwordHash = await argon2.hash(PW, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  await db.user.create({ data: { username: 'admin', fullName: 'P23 Admin', role: 'ADMIN', passwordHash, scope: null } });
  assert.equal(await db.asset.count(), 0, 'the new database holds no assets');
  assert.equal(await db.assignment.count(), 0, 'the new database holds no assignments');

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'p23-sequences-'));
  worldDir = dir;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      UPLOAD_DIR: dir,
      PORT: String(PORT),
      LOGIN_RATE_LIMIT: '1000',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  worldChild = child;
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  let up = false;
  for (let i = 0; i < 150 && !up; i += 1) {
    try {
      up = (await fetch(`http://localhost:${PORT}/health`)).ok;
    } catch {
      /* not yet */
    }
    if (!up) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!up || child.exitCode !== null) {
    child.kill('SIGKILL');
    await db.$disconnect().catch(() => {});
    throw new Error(`the p23 server on :${PORT} did not start (is the port taken? set P23_PORT):\n${log}`);
  }

  const client = new Client(`http://localhost:${PORT}`);
  const login = await client.req('POST', '/auth/login', { body: { username: 'admin', password: PW } });
  assert.equal(login.status, 200, `login: ${JSON.stringify(login.body)}`);

  world = { name, dbUrl, dir, child, client, db, log: () => log };

  // The Phones category exists from the start (a category is not a code): PHN codes are generated inside it.
  const phones = await post('/asset-categories', { name: `P23 Phones ${RUN}`, codePrefix: 'PHN' });
  f.phonesCategory = phones;
});

after(async () => {
  if (worldChild) worldChild.kill('SIGKILL');
  if (world) await world.db.$disconnect().catch(() => {});
  if (worldName) await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${worldName}" WITH (FORCE)`).catch(() => {});
  if (worldDir) await fs.promises.rm(worldDir, { recursive: true, force: true }).catch(() => {});
  await prisma.$disconnect();
});

/* ───────────────────────── 1. an empty restore is a no-op ───────────────────────── */

test('restoring an EMPTY backup leaves the counters alone — the first phone is PHN-000001', async () => {
  assert.equal(await phoneCounter(), null, 'nothing has generated a PHN code yet, so no PHN sequence exists');

  const r = await apply(backupFile({}));
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  const result = r.body.data;
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.created, 0);
  assert.deepEqual(result.sequences, { assets: {}, assignment: 0 }, 'a restore without codes reports no counter');
  assert.equal(await phoneCounter(), null, 'an empty restore must not create a counter (the sequence stays at its START)');

  const phone = await createPhone(f.phonesCategory.id, `P23 ${RUN} first phone`);
  assert.equal(phone.code, 'PHN-000001', 'the first phone ever created is PHN-000001');
  const now = await phoneCounter();
  assert.deepEqual(now, { lastUsed: 1, isCalled: true, next: 2 });
  note(`PHN counter: no sequence yet → after an EMPTY restore still no sequence → created ${phone.code} (counter ${show(now)})`);
});

/* ───────────────────────── 2. a restore advances the counter ───────────────────────── */

test('restoring a file with PHN-000122 moves the phone counter to 122 — the next phone is PHN-000123', async () => {
  f.restoredPhone = crypto.randomUUID();
  const cat = f.phonesCategory;
  const file = backupFile({
    categories: [{ id: cat.id, name: cat.name, parentId: null, codePrefix: 'PHN', kind: 'physical', isActive: true }],
    assets: [
      {
        id: f.restoredPhone,
        code: 'PHN-000122',
        categoryId: cat.id,
        name: `P23 ${RUN} restored phone`,
        serialNumber: null,
        qty: 1,
        condition: 'GOOD',
        status: 'AVAILABLE',
        roomId: null,
        notes: null,
      },
    ],
  });

  const before = await phoneCounter();
  assert.deepEqual(before, { lastUsed: 1, isCalled: true, next: 2 }, 'the counter sits at 1 before the restore');

  const r = await apply(file);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  const result = r.body.data;
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.counts.assets.created, 1, 'the restored phone was created');
  assert.equal(result.sequences.assets.PHN, 122, 'the helper reports the highest PHN code in the database');

  const restored = await world.db.asset.findUnique({ where: { code: 'PHN-000122' } });
  assert.equal(restored.id, f.restoredPhone, 'the restored phone kept its code and its id');

  const after = await phoneCounter();
  assert.deepEqual(after, { lastUsed: 122, isCalled: true, next: 123 }, 'the phone counter jumped to the highest restored code');

  const next = await createPhone(f.phonesCategory.id, `P23 ${RUN} phone after restore`);
  assert.equal(next.code, 'PHN-000123', 'the next created phone continues after the restored code');
  note(`PHN counter: ${show(before)} → after restoring PHN-000122 ${show(after)} → created ${next.code}`);
});

/* ───────────────────────── 3. twice is not twice as far ───────────────────────── */

test('applying the same file twice does not advance the counter twice — SIM-000777, then SIM-000778', async () => {
  f.simsCategory = await post('/asset-categories', { name: `P23 Sims ${RUN}`, codePrefix: 'SIM' });
  f.simAsset = crypto.randomUUID();
  const file = backupFile({
    categories: [{ id: f.simsCategory.id, name: f.simsCategory.name, parentId: null, codePrefix: 'SIM', kind: 'physical', isActive: true }],
    assets: [
      {
        id: f.simAsset,
        code: 'SIM-000777',
        categoryId: f.simsCategory.id,
        name: `P23 ${RUN} restored sim`,
        qty: 1,
        condition: 'GOOD',
        status: 'AVAILABLE',
      },
    ],
  });

  assert.equal(await simCounter(), null, 'no SIM code has been generated yet');

  const first = await apply(file);
  assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 800));
  assert.equal(first.body.data.counts.assets.created, 1);
  assert.equal(first.body.data.sequences.assets.SIM, 777, 'the helper reports the highest SIM code in the database');
  const afterFirst = await simCounter();
  assert.deepEqual(afterFirst, { lastUsed: 777, isCalled: true, next: 778 }, 'the counter moved to SIM-000777');

  // The same file again: every row already exists (same id) → update, and the counter must not move a second time.
  const second = await apply(file);
  assert.equal(second.status, 200, JSON.stringify(second.body).slice(0, 800));
  assert.equal(second.body.data.created, 0, 'nothing is created by the second apply');
  assert.ok(second.body.data.updated >= 2, 'the category and the asset are updated in place');
  assert.equal(second.body.data.sequences.assets.SIM, 777, 'the reported counter is the database maximum, not a sum');
  const afterSecond = await simCounter();
  assert.deepEqual(afterSecond, afterFirst, 'the second apply leaves the counter exactly where it was');

  const sim = await post('/assets', { categoryId: f.simsCategory.id, name: `P23 ${RUN} sim after double apply` });
  assert.equal(sim.code, 'SIM-000778', 'one step forward, not two');

  // …and the file is now OLDER than the database: the counter must not be dragged back to 777.
  const third = await apply(file);
  assert.equal(third.status, 200, JSON.stringify(third.body).slice(0, 800));
  assert.equal(third.body.data.sequences.assets.SIM, 778, 'the database (SIM-000778) wins over the file (SIM-000777)');
  const afterThird = await simCounter();
  assert.deepEqual(afterThird, { lastUsed: 778, isCalled: true, next: 779 });
  note(`SIM counter: no sequence yet → apply #1 of SIM-000777 ${show(afterFirst)} → apply #2 ${show(afterSecond)} → created ${sim.code} → applying the now-older file again ${show(afterThird)}`);
});

/* ───────────────────────── 4. assignment codes ───────────────────────── */

test('restoring a handover A-000134 moves the assignment counter — the next handover is A-000135', async () => {
  f.dept = crypto.randomUUID();
  f.employee = crypto.randomUUID();
  f.assignment = crypto.randomUUID();
  const cat = f.phonesCategory;
  const file = backupFile({
    departments: [{ id: f.dept, name: `P23 Dept ${RUN}`, type: 'HOSPITAL', sortOrder: 0, parentId: null }],
    employees: [
      {
        id: f.employee,
        fullName: `P23 Employee ${RUN}`,
        departmentTeamId: f.dept,
        roomId: null,
        phoneContact: null,
        internalEmail: null,
        status: 'ACTIVE',
        notes: null,
      },
    ],
    categories: [{ id: cat.id, name: cat.name, parentId: null, codePrefix: 'PHN', kind: 'physical', isActive: true }],
    assets: [
      {
        id: f.restoredPhone,
        code: 'PHN-000122',
        categoryId: cat.id,
        name: `P23 ${RUN} restored phone`,
        qty: 1,
        condition: 'GOOD',
        status: 'AVAILABLE',
      },
    ],
    assignments: [
      {
        id: f.assignment,
        assignmentCode: 'A-000134',
        type: 'GENERAL',
        status: 'ACTIVE',
        employeeId: f.employee,
        workIdentityId: null,
        assetId: f.restoredPhone,
        assignedAt: new Date().toISOString(),
        expectedReturnAt: null,
        returnedAt: null,
        notes: `P23 ${RUN} restored handover`,
      },
    ],
  });

  const before = await assignmentCounter();
  assert.deepEqual(before, { lastUsed: 1, isCalled: false, next: 1 }, 'the migration created the assignment counter at 1');

  const r = await apply(file);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  const result = r.body.data;
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.counts.assignments.created, 1, 'the handover was restored');
  assert.equal(result.sequences.assignment, 134);

  const restored = await world.db.assignment.findUnique({ where: { id: f.assignment } });
  assert.equal(restored.assignmentCode, 'A-000134', 'the restored handover kept its code');
  const after = await assignmentCounter();
  assert.deepEqual(after, { lastUsed: 134, isCalled: true, next: 135 }, 'the assignment counter moved to 134');

  const asset = await post('/assets', { categoryId: f.phonesCategory.id, name: `P23 ${RUN} asset for the next handover` });
  const handover = await post('/assignments/generic', { type: 'GENERAL', employeeId: f.employee, assetId: asset.id });
  assert.equal(handover.assignmentCode, 'A-000135', 'the next handover continues after the restored code');
  note(`assignment counter: ${show(before)} → after restoring A-000134 ${show(after)} → created ${handover.assignmentCode}`);
});

/* ───────────────────────── 5. an import with explicit codes ───────────────────────── */

test('an Excel import with an explicit ADP-000090 makes the next adapter ADP-000091', async () => {
  const adapters = await post('/asset-categories', { name: `P23 Adapters ${RUN}`, codePrefix: 'ADP' });
  assert.equal(await adapterCounter(), null, 'no ADP code has been generated yet');

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.getRow(1).values = ['Name*', 'Code'];
  ws.getRow(2).values = [`P23 ${RUN} imported adapter`, 'ADP-000090'];
  const xlsx = Buffer.from(await wb.xlsx.writeBuffer());

  const preview = await world.client.sheetRequest('/import/preview', xlsx, { type: 'assets', categoryId: adapters.id });
  assert.equal(preview.status, 200, JSON.stringify(preview.body).slice(0, 500));
  assert.equal(preview.body.data.summary.willCreate, 1, 'the row previews as create');
  assert.equal(await adapterCounter(), null, 'a preview writes nothing, so it must not create the counter');

  const r = await world.client.sheetRequest('/import/apply', xlsx, { type: 'assets', categoryId: adapters.id });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  assert.equal(r.body.data.created, 1);
  assert.deepEqual(r.body.data.errors, []);

  const imported = await world.db.asset.findUnique({ where: { code: 'ADP-000090' } });
  assert.ok(imported, 'the imported asset kept the code from the sheet');
  const after = await adapterCounter();
  assert.deepEqual(after, { lastUsed: 90, isCalled: true, next: 91 }, 'the import moved the adapter counter to 90');

  const next = await post('/assets', { categoryId: adapters.id, name: `P23 ${RUN} adapter after import` });
  assert.equal(next.code, 'ADP-000091', 'the next adapter continues after the imported code');
  note(`ADP counter: no sequence yet → after importing ADP-000090 ${show(after)} → created ${next.code}`);
});
