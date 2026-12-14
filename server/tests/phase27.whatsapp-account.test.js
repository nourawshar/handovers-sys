'use strict';
/**
 * Phase 27 follow-up — a WhatsApp account IS a phone number: the handover creates it, and the API lets one be
 * created by hand. Both doors must agree.
 *
 *   1) AUTO-CREATE ON HANDOVER — POST /assignments/phone with wa1PhoneNumber / wa2PhoneNumber creates the
 *      kind=WHATSAPP account of a number the inventory does not know yet (identifier = the digits-only number,
 *      no password, notes naming the assignment) and binds it to the handover in the same transaction. A number
 *      another LIVE assignment holds stays a 409: it is never stolen and never duplicated. The draft activate path
 *      (`POST /assignments/:id/activate`) does the same for a phone draft that carries numbers.
 *   2) MANUAL CREATE — POST /accounts with kind=WHATSAPP needs NO password (it signs in by SMS; the cell is the
 *      optional 2-step PIN) and answers `hasPassword: false` until a PIN is stored. GMAIL / BITRIX / OTHER still
 *      need one.
 *   3) EXCEL IMPORT — a NEW WHATSAPP row may leave Password* empty; a new GMAIL row still may not.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and cleans its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p27wa
 *   DATABASE_URL='postgresql://postgres@localhost:5433/p27wa?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3173 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3173 node --test tests/phase27.whatsapp-account.test.js
 *
 * The suite sets the seed admin's password on its own scratch database, so it does not need SEED_ADMIN_PASSWORD.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const argon2 = require('argon2');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase27.whatsapp-account.test.js needs BASE_URL (your own server, e.g. http://localhost:3173)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase27.whatsapp-account.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');
const { decrypt } = require('../src/utils/crypto');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MASK = '••••••••';

/* ───────────────────────────── tiny API client (same shape as the other suites) ───────────────────────────── */

const PASSWORD = 'Admin#12345';
const ADMIN = 'admin';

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
  /** Multipart upload of an .xlsx buffer plus text fields; answers like req(). */
  async upload(path, buffer, fields = {}, filename = 'accounts.xlsx') {
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type: XLSX }), filename);
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    const res = await fetch(`${BASE}/api/v1${path}`, { method: 'POST', headers: { Cookie: this.cookieHeader() }, body: fd });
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

let admin;
async function login() {
  admin = new Client();
  const r = await admin.req('POST', '/auth/login', { body: { username: ADMIN, password: PASSWORD } });
  assert.equal(r.status, 200, `login ${ADMIN}: ${JSON.stringify(r.body)}`);
}

/* ───────────────────────────── fixture ───────────────────────────── */

const RUN = Date.now().toString(36);
const NAME_PREFIX = 'P27WA '; // every asset this suite creates
const TAG = `${NAME_PREFIX}${RUN}`;

let seq = 0;
/** A phone number, digits only and unique per call — it becomes the identifier of the account it creates. */
const phoneNumber = () => `90${String(Date.now()).slice(-9)}${String(seq++).padStart(2, '0')}`;
const imei = () => `35${String(Date.now()).slice(-9)}${String(seq++).padStart(4, '0')}`; // 15 digits

const fx = { employeeId: null, category: null, numbers: [], assignments: {}, phones: [] };

/** A phone asset for a handover. */
async function createPhone(label) {
  const r = await admin.req('POST', '/assets', {
    body: { categoryId: fx.category, name: `${TAG} ${label} phone`, condition: 'GOOD', phone: { imei: imei() } },
  });
  assert.equal(r.status, 201, `create the "${label}" phone: ${JSON.stringify(r.body)}`);
  fx.phones.push(r.body.data.id);
  return r.body.data.id;
}

/** A phone handover; `wa` is the number of WhatsApp slot 1 (and of SIM 1 — the SIM number is the single source). */
async function handover(label, wa, extra = {}) {
  const phoneAssetId = await createPhone(label);
  const r = await admin.req('POST', '/assignments/phone', { body: { employeeId: fx.employeeId, phoneAssetId, wa1PhoneNumber: wa, ...extra } });
  if (r.status === 201) fx.assignments[label] = r.body.data.id;
  return { ...r, phoneAssetId };
}

/** The WHATSAPP account of a number, straight from the database (the row every route reads). */
const accountOf = (identifier) => prisma.account.findUnique({ where: { kind_identifier: { kind: 'WHATSAPP', identifier } } });

/** Delete everything this suite owns (also re-runnable after a crashed run). */
async function cleanup() {
  const assets = await prisma.asset.findMany({ where: { name: { startsWith: NAME_PREFIX } }, select: { id: true } });
  const assetIds = assets.map((a) => a.id);
  const rows = assetIds.length
    ? await prisma.assignment.findMany({
        where: { OR: [{ assetId: { in: assetIds } }, { items: { some: { assetId: { in: assetIds } } } }] },
        select: { id: true },
      })
    : [];
  const ids = [...new Set([...Object.values(fx.assignments), ...rows.map((r) => r.id)])];
  if (ids.length) {
    await prisma.account.updateMany({ where: { currentAssignmentId: { in: ids } }, data: { currentAssignmentId: null } });
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } }); // RESTRICT
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: ids } } });
    await prisma.assignment.deleteMany({ where: { id: { in: ids } } }); // items + phone details cascade
  }
  if (assetIds.length) await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
  // Both doors create accounts keyed by the number: those are the rows this suite owns.
  await prisma.account.deleteMany({ where: { identifier: { in: fx.numbers } } });
  fx.assignments = {};
  fx.phones = [];
  fx.numbers = [];
}

before(async () => {
  // The seed password comes from SEED_ADMIN_PASSWORD, which this suite does not know: set a known one on this
  // scratch database (argon2id, the same parameters the seed uses).
  await prisma.user.update({
    where: { username: ADMIN },
    data: { passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 }) },
  });
  await cleanup();

  const sofia = await prisma.employee.findFirst({ where: { fullName: 'Sofia Petrova' } }); // Call Center, room TR1
  assert.ok(sofia, 'the seed is loaded (Sofia Petrova)');
  const phones = await prisma.assetCategory.findFirst({ where: { name: 'Phones' } });
  assert.ok(phones, 'the seed has the Phones category');
  fx.employeeId = sofia.id;
  fx.category = phones.id;

  await login();
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. auto-create on a phone handover ───────────────────────────── */

test('a handover with a brand-new number creates exactly one WHATSAPP account and binds it', async () => {
  const number = phoneNumber();
  fx.numbers.push(number);

  const r = await handover('auto', number);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const assignment = r.body.data;
  assert.equal(assignment.phoneDetail.wa1PhoneNumber, number, 'the number is recorded on the handover');

  const account = await accountOf(number);
  assert.ok(account, 'the handover created the account of the number');
  assert.equal(account.kind, 'WHATSAPP');
  assert.equal(account.identifier, number, 'the identifier is the number as it was handed over (digits only)');
  assert.equal(account.isActive, true);
  assert.equal(account.isWhatsAppBackup, false);
  assert.equal(account.email, null);
  assert.equal(account.notes, `created automatically from phone handover ${assignment.assignmentCode}`);
  assert.equal(account.currentAssignmentId, assignment.id, 'the new account is bound to the handover');
  assert.equal(decrypt(account.passwordEnc), '', 'a WhatsApp account has no password — the payload is empty, not null');
  assert.equal(await prisma.account.count({ where: { kind: 'WHATSAPP', identifier: number } }), 1, 'exactly one row');

  // …and it is a normal account of the inventory: the accounts screen lists it, without a password.
  const list = await admin.req('GET', `/accounts?kind=WHATSAPP&identifier=${encodeURIComponent(number)}`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.data.length, 1, JSON.stringify(list.body));
  assert.equal(list.body.data[0].id, account.id);
  assert.equal(list.body.data[0].hasPassword, false, 'hasPassword is false: there is no password to show');
  assert.equal(list.body.data[0].password, MASK);
  assert.equal(list.body.data[0].currentAssignmentId, assignment.id);

  // DoD evidence: the auto-created account as the API returns it.
  const one = await admin.req('GET', `/accounts/${account.id}`);
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(one.body.data.hasPassword, false);
  console.log('[DoD] auto-created WHATSAPP account (GET /accounts/:id):\n' + JSON.stringify(one.body.data, null, 2));
});

test('a second handover of the same number is a 409 — never stolen, never duplicated', async () => {
  const number = fx.numbers[0];
  const held = await accountOf(number);
  const first = fx.assignments.auto;

  const r = await handover('taken', number);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error.key, 'whatsappAccountInUse', JSON.stringify(r.body.error));
  assert.equal(r.body.error.params.identifier, number);

  const after = await accountOf(number);
  assert.equal(after.id, held.id, 'the same row, not a copy');
  assert.equal(after.currentAssignmentId, first, 'the account was not moved to the refused handover');
  assert.equal(await prisma.account.count({ where: { kind: 'WHATSAPP', identifier: number } }), 1);
  const asset = await prisma.asset.findUnique({ where: { id: r.phoneAssetId }, select: { status: true } });
  assert.equal(asset.status, 'AVAILABLE', 'the refused handover left its phone free');
});

test('returning the handover releases the account; the same number handed out again creates nothing new', async () => {
  const number = fx.numbers[0];
  const created = await accountOf(number);

  const ret = await admin.req('POST', `/assignments/${fx.assignments.auto}/return`, { body: {} });
  assert.equal(ret.status, 200, JSON.stringify(ret.body));
  assert.equal((await accountOf(number)).currentAssignmentId, null, 'the number went back to the pool');

  const again = await handover('again', number);
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.data.phoneDetail.wa1PhoneNumber, number);

  const reused = await accountOf(number);
  assert.equal(reused.id, created.id, 'the handover reused the account instead of inventing a second one');
  assert.equal(reused.currentAssignmentId, again.body.data.id, 'and bound it to the new handover');
  assert.equal(await prisma.account.count({ where: { kind: 'WHATSAPP', identifier: number } }), 1, 'still exactly one row');
});

test('a draft that carries a number creates and binds its account on activation', async () => {
  const number = phoneNumber();
  fx.numbers.push(number);
  const phoneAssetId = await createPhone('draft');

  const draft = await admin.req('POST', '/assignments', { body: { type: 'PHONE', employeeId: fx.employeeId, assetId: phoneAssetId } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const id = draft.body.data.id;
  fx.assignments.draft = id;
  assert.equal(await accountOf(number), null, 'a draft alone creates no account');

  // The wizard is the door that fills a phone detail; a draft that already carries a number reaches activate() this way.
  await prisma.phoneAssignmentDetail.upsert({
    where: { assignmentId: id },
    update: { wa1PhoneNumber: number, sim1Number: number },
    create: { assignmentId: id, wa1PhoneNumber: number, sim1Number: number },
  });

  const act = await admin.req('POST', `/assignments/${id}/activate`);
  assert.equal(act.status, 200, JSON.stringify(act.body));
  assert.equal(act.body.data.status, 'ACTIVE');

  const { assignmentCode } = await prisma.assignment.findUnique({ where: { id }, select: { assignmentCode: true } });
  const account = await accountOf(number);
  assert.ok(account, 'activation created the account of the draft’s number');
  assert.equal(account.currentAssignmentId, id, 'and bound it to the activated handover');
  assert.equal(account.notes, `created automatically from phone handover ${assignmentCode}`);
});

/* ───────────────────────────── 2. manual create ───────────────────────────── */

test('POST /accounts kind=WHATSAPP without a password is a 201 with hasPassword false', async () => {
  const number = phoneNumber();
  fx.numbers.push(number);

  const r = await admin.req('POST', '/accounts', { body: { kind: 'WHATSAPP', identifier: number, subcategory: 'WhatsApp Business' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const row = r.body.data;
  assert.equal(row.kind, 'WHATSAPP');
  assert.equal(row.identifier, number);
  assert.equal(row.hasPassword, false, 'no password was given, so there is none to report');
  assert.equal(row.password, MASK, 'the mask is still the only password the client sees');
  assert.equal(row.isActive, true);
  assert.equal(row.currentAssignmentId, null);

  const stored = await accountOf(number);
  assert.equal(stored.passwordEnc !== null, true, 'the column is NOT nullable — the empty payload is stored');
  assert.equal(decrypt(stored.passwordEnc), '', 'an absent password is stored as an empty string');

  // The single row and the list agree.
  const one = await admin.req('GET', `/accounts/${row.id}`);
  assert.equal(one.body.data.hasPassword, false);
  const list = await admin.req('GET', `/accounts?kind=WHATSAPP&identifier=${encodeURIComponent(number)}`);
  assert.equal(list.body.data[0].hasPassword, false);

  // DoD evidence: the hand-made WhatsApp account as the API returns it.
  console.log('[DoD] hand-made WHATSAPP account without a password (POST /accounts → 201):\n' + JSON.stringify(row, null, 2));
});

test('the same create with a 2-step PIN stores it and reports hasPassword true', async () => {
  const number = phoneNumber();
  fx.numbers.push(number);
  const pin = 'PIN-27-1234';

  const r = await admin.req('POST', '/accounts', { body: { kind: 'WHATSAPP', identifier: number, password: pin } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.hasPassword, true, 'a stored PIN is still a stored password');
  assert.equal(r.body.data.password, MASK, 'the mask never becomes the PIN');

  assert.equal(decrypt((await accountOf(number)).passwordEnc), pin, 'the PIN is what the column holds');

  const one = await admin.req('GET', `/accounts/${r.body.data.id}`);
  assert.equal(one.body.data.hasPassword, true);
  const list = await admin.req('GET', `/accounts?kind=WHATSAPP&identifier=${encodeURIComponent(number)}`);
  assert.equal(list.body.data[0].hasPassword, true);
});

test('a GMAIL create without a password is still a 400', async () => {
  const address = `p27wa.${RUN}.nopass@gmail.test`;
  const r = await admin.req('POST', '/accounts', { body: { kind: 'GMAIL', identifier: address, email: address } });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  assert.equal(r.body.error.details[0].path, 'password', JSON.stringify(r.body.error.details));
  assert.equal(await prisma.account.findUnique({ where: { kind_identifier: { kind: 'GMAIL', identifier: address } } }), null, 'nothing was written');

  // BITRIX cannot either: only WHATSAPP is excused.
  const bitrix = await admin.req('POST', '/accounts', { body: { kind: 'BITRIX', identifier: `p27wa.${RUN}.bitrix` } });
  assert.equal(bitrix.status, 400, JSON.stringify(bitrix.body));
  assert.equal(bitrix.body.error.details[0].path, 'password');
});

/* ───────────────────────────── 3. Excel import ───────────────────────────── */

/** One-sheet workbook (the template's own sheet name), headers + rows, no styling. */
async function makeWorkbook(headers, rows, sheetName = 'Accounts') {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  ws.getRow(1).values = headers;
  rows.forEach((row, i) => ws.getRow(i + 2).values = row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('importing a new WHATSAPP row with no password succeeds; a new GMAIL row with no password still errors', async () => {
  const headers = ['Kind*', 'Identifier*', 'Email', 'Password*', 'Subcategory', 'WhatsApp backup', 'Active', 'Notes'];
  const number = phoneNumber();
  fx.numbers.push(number);
  const address = `p27wa.${RUN}.importnopass@gmail.test`;

  const sheet = await makeWorkbook(headers, [
    ['WHATSAPP', number, '', '', 'WhatsApp Business', 'no', 'yes', 'imported without a password'],
    ['GMAIL', address, '', '', 'GMail', 'no', '', ''],
  ]);

  const preview = await admin.upload('/import/preview', sheet, { type: 'accounts' });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.data.rows.map((x) => x.action), ['create', 'error'], JSON.stringify(preview.body.data.rows));
  assert.deepEqual(preview.body.data.summary, { rows: 2, willCreate: 1, willUpdate: 0, willRestore: 0, errors: 1, skipped: 0 });
  assert.equal(preview.body.data.rows[1].errors[0].key, 'importAccountPasswordRequired');
  assert.equal(preview.body.data.rows[1].errors[0].column, 'Password*');

  const applied = await admin.upload('/import/apply', sheet, { type: 'accounts' });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.created, 1, JSON.stringify(applied.body.data));
  assert.deepEqual(applied.body.data.errors.map((e) => e.row), [3]);

  const stored = await accountOf(number);
  assert.ok(stored, 'the imported WHATSAPP account exists');
  assert.equal(stored.isActive, true);
  assert.equal(stored.notes, 'imported without a password');
  assert.equal(decrypt(stored.passwordEnc), '', 'an empty Password cell is stored as an empty payload');
  assert.equal(await prisma.account.findUnique({ where: { kind_identifier: { kind: 'GMAIL', identifier: address } } }), null, 'the GMAIL row wrote nothing');

  const list = await admin.req('GET', `/accounts?kind=WHATSAPP&identifier=${encodeURIComponent(number)}`);
  assert.equal(list.body.data.length, 1, 'the imported row is a normal account of the inventory');
  assert.equal(list.body.data[0].hasPassword, false);
});
