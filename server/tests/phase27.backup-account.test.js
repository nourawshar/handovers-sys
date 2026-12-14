'use strict';
/**
 * Phase 27 — card BE-27: the WhatsApp backup Gmail is a LINKED ACCOUNT, not free text.
 *
 *   - GET /accounts?availableForBackup=1   = the wizard's dropdown in one request: GMAIL + active + backup + free
 *   - POST /assignments/phone accepts wa1BackupAccountId / wa2BackupAccountId: the account must exist, be a GMAIL,
 *     active, flagged isWhatsAppBackup and free — otherwise a keyed 409 names the account (and its holder); on
 *     success the account is bound to the handover and its address is mirrored into wa1/wa2BackupEmail
 *   - the detail / return-form payloads carry the linked accounts (id, identifier, email) beside the text fields
 *   - the return releases the linked accounts exactly like the Bitrix login, so they are free again
 *   - a text-only handover (Excel imports still send this) keeps working with a null link — no account is invented
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and cleans its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p27a
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p27a?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3171 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3171 node --test tests/phase27.backup-account.test.js
 *
 * The suite sets the seed admin's password on its own scratch database, so it does not need SEED_ADMIN_PASSWORD.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const argon2 = require('argon2');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase27.backup-account.test.js needs BASE_URL (your own server, e.g. http://localhost:3171)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase27.backup-account.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to touch handovers_dev — use a scratch database');

const prisma = require('../src/db');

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
}

let admin;
async function login() {
  admin = new Client();
  const r = await admin.req('POST', '/auth/login', { body: { username: ADMIN, password: PASSWORD } });
  assert.equal(r.status, 200, `login ${ADMIN}: ${JSON.stringify(r.body)}`);
}

/* ───────────────────────────── fixture ───────────────────────────── */

const RUN = Date.now().toString(36);
const ID_PREFIX = `p27.${RUN}.`; // every account this suite creates — `q=<RUN>` isolates them from the seed
const NAME_PREFIX = 'P27 '; // every asset this suite creates
const TAG = `${NAME_PREFIX}${RUN}`;
const ident = (label) => `${ID_PREFIX}${label}@gmail.test`;

let seq = 0;
const imei = () => `35${String(Date.now()).slice(-9)}${String(seq++).padStart(4, '0')}`; // 15 digits, unique per fixture

const fx = { accounts: {}, assignments: {}, codes: {}, employeeId: null, category: null, phones: [] };

/** POST /accounts as the admin; `label` is the fixture's handle on the row. */
async function createAccount(label, extra = {}) {
  const r = await admin.req('POST', '/accounts', {
    body: { kind: 'GMAIL', identifier: ident(label), email: ident(label), password: 'P27-Pass-1!', ...extra },
  });
  assert.equal(r.status, 201, `create the "${label}" account: ${JSON.stringify(r.body)}`);
  fx.accounts[label] = r.body.data;
  return r.body.data;
}

/** A phone asset for a handover. */
async function createPhone(label) {
  const r = await admin.req('POST', '/assets', {
    body: { categoryId: fx.category, name: `${TAG} ${label} phone`, condition: 'GOOD', phone: { imei: imei() } },
  });
  assert.equal(r.status, 201, `create the "${label}" phone: ${JSON.stringify(r.body)}`);
  fx.phones.push(r.body.data.id);
  return r.body.data.id;
}

/** A phone handover; `links` carries wa1BackupAccountId / wa2BackupAccountId when the test wants a linked backup. */
async function handover(label, links = {}, extra = {}) {
  const phoneAssetId = await createPhone(label);
  const r = await admin.req('POST', '/assignments/phone', { body: { employeeId: fx.employeeId, phoneAssetId, ...extra, ...links } });
  if (r.status === 201) {
    fx.assignments[label] = r.body.data.id;
    fx.codes[label] = r.body.data.assignmentCode;
  }
  return { ...r, phoneAssetId };
}

/** Delete everything this suite owns (also re-runnable after a crashed run). */
async function cleanup() {
  const accounts = await prisma.account.findMany({ where: { identifier: { startsWith: ID_PREFIX } }, select: { id: true } });
  const accountIds = accounts.map((a) => a.id);
  const assignmentIds = await prisma.assignment.findMany({ where: { phoneDetail: { is: { wa1BackupAccountId: { in: accountIds } } } }, select: { id: true } });
  const ids = [...new Set([...Object.values(fx.assignments), ...assignmentIds.map((a) => a.id)])];
  if (ids.length) {
    await prisma.account.updateMany({ where: { currentAssignmentId: { in: ids } }, data: { currentAssignmentId: null } });
    await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: ids } } }); // RESTRICT
    await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: ids } } }); // comparison fields cascade
    await prisma.assignment.deleteMany({ where: { id: { in: ids } } }); // items + phone details cascade
  }
  // A text-only fixture assignment has no link to find: remove the suite's draft/active rows by employee + phone name.
  const assets = await prisma.asset.findMany({ where: { name: { startsWith: NAME_PREFIX } }, select: { id: true } });
  const assetIds = assets.map((a) => a.id);
  if (assetIds.length) {
    const rows = await prisma.assignment.findMany({ where: { assetId: { in: assetIds } }, select: { id: true } });
    const rowIds = rows.map((r) => r.id);
    if (rowIds.length) {
      await prisma.account.updateMany({ where: { currentAssignmentId: { in: rowIds } }, data: { currentAssignmentId: null } });
      await prisma.assignmentTimelineEntry.deleteMany({ where: { assignmentId: { in: rowIds } } });
      await prisma.returnRecord.deleteMany({ where: { assignmentId: { in: rowIds } } });
      await prisma.assignment.deleteMany({ where: { id: { in: rowIds } } });
    }
    await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
  }
  if (accountIds.length) {
    await prisma.photo.deleteMany({ where: { accountId: { in: accountIds } } });
    await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
  }
  fx.assignments = {};
  fx.codes = {};
  fx.accounts = {};
  fx.phones = [];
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

  await createAccount('backup1', { isWhatsAppBackup: true, subcategory: 'GMail for WhatsApp backup' });
  await createAccount('backup2', { isWhatsAppBackup: true, subcategory: 'GMail for WhatsApp backup' });
  await createAccount('backup3', { isWhatsAppBackup: true, subcategory: 'GMail for WhatsApp backup' });
  await createAccount('plain'); // a GMAIL that is NOT flagged as a backup
  await createAccount('wa', { kind: 'WHATSAPP', email: null, subcategory: 'WhatsApp Business' });
  await createAccount('inactive', { isWhatsAppBackup: true });
  const off = await admin.req('PATCH', `/accounts/${fx.accounts.inactive.id}`, { body: { isActive: false } });
  assert.equal(off.status, 200, `deactivate the "inactive" account: ${JSON.stringify(off.body)}`);
});

/* ───────────────────────────── tests (they share one fixture: they run IN FILE ORDER) ───────────────────────────── */

test('GET /accounts?availableForBackup=1 answers the dropdown: free GMAIL backup accounts only', async () => {
  const r = await admin.req('GET', `/accounts?availableForBackup=1&q=${RUN}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ids = r.body.data.map((a) => a.id).sort();
  assert.deepEqual(ids, [fx.accounts.backup1.id, fx.accounts.backup2.id, fx.accounts.backup3.id].sort());
  for (const row of r.body.data) {
    assert.equal(row.kind, 'GMAIL');
    assert.equal(row.isWhatsAppBackup, true);
    assert.equal(row.isActive, true);
    assert.equal(row.currentAssignmentId, null);
    assert.equal(row.currentAssignment, null);
    assert.equal(row.password, '••••••••'); // the mask still holds
  }

  // A contradictory pair matches nothing instead of silently overriding the caller's kind filter.
  const contradictory = await admin.req('GET', `/accounts?availableForBackup=1&kind=WHATSAPP&q=${RUN}`);
  assert.equal(contradictory.status, 200);
  assert.deepEqual(contradictory.body.data, []);
});

test('a handover with wa1BackupAccountId binds the account and mirrors its address into the text field', async () => {
  const backup = fx.accounts.backup1;
  const r = await handover('linked1', { wa1BackupAccountId: backup.id });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const detail = r.body.data;

  assert.equal(detail.phoneDetail.wa1BackupAccountId, backup.id);
  assert.equal(detail.phoneDetail.wa1BackupEmail, backup.email, 'the text column mirrors the linked account');
  assert.deepEqual(detail.phoneDetail.wa1BackupAccount, { id: backup.id, identifier: backup.identifier, email: backup.email });
  assert.equal(detail.phoneDetail.wa2BackupAccountId, null);
  assert.equal(detail.phoneDetail.wa2BackupAccount, null);

  // The account is now ASSIGNED, and the row says to whom (the accounts screen reads this).
  const row = await admin.req('GET', `/accounts/${backup.id}`);
  assert.equal(row.status, 200, JSON.stringify(row.body));
  assert.equal(row.body.data.currentAssignmentId, detail.id);
  assert.equal(row.body.data.currentAssignment.id, detail.id);
  assert.equal(row.body.data.currentAssignment.assignmentCode, detail.assignmentCode);
  assert.equal(row.body.data.currentAssignment.employee.id, fx.employeeId);
  assert.equal(row.body.data.currentAssignment.employee.fullName, 'Sofia Petrova');

  // …and the dropdown no longer offers it.
  const free = await admin.req('GET', `/accounts?availableForBackup=1&q=${RUN}`);
  assert.deepEqual(free.body.data.map((a) => a.id).sort(), [fx.accounts.backup2.id, fx.accounts.backup3.id].sort());

  // The assignment detail carries the link beside the text field.
  const got = await admin.req('GET', `/assignments/${detail.id}`);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.deepEqual(got.body.data.phoneDetail.wa1BackupAccount, { id: backup.id, identifier: backup.identifier, email: backup.email });
  assert.equal(got.body.data.phoneDetail.wa1BackupEmail, backup.email);

  // The receipt (the return form's out snapshot) shows the mirrored address and the link.
  const form = await admin.req('GET', `/assignments/${detail.id}/return-form`);
  assert.equal(form.status, 200, JSON.stringify(form.body));
  assert.equal(form.body.data.out.wa1BackupEmail, backup.email);
  assert.deepEqual(form.body.data.backupAccounts, { wa1: { id: backup.id, identifier: backup.identifier, email: backup.email }, wa2: null });

  // DoD evidence: the handover detail JSON the card asks to see.
  console.log('[DoD] handover detail phoneDetail:\n' + JSON.stringify(detail.phoneDetail, null, 2));
});

test('a second handover naming the same account is a 409 naming the assignment that holds it', async () => {
  const r = await handover('taken', { wa1BackupAccountId: fx.accounts.backup1.id });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  const err = r.body.error;
  assert.equal(err.key, 'accountInUseByAssignment');
  assert.equal(err.params.assignmentCode, fx.codes.linked1);
  assert.match(err.message, new RegExp(fx.accounts.backup1.identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(err.message, new RegExp(fx.codes.linked1));
  assert.equal(err.details[0].path, 'wa1BackupAccountId');
  assert.equal(err.details[0].assignmentCode, fx.codes.linked1);

  // Nothing was written: the phone of the refused handover is still AVAILABLE, and no second holder exists.
  const asset = await prisma.asset.findUnique({ where: { id: r.phoneAssetId }, select: { status: true, currentHolderEmployeeId: true } });
  assert.deepEqual(asset, { status: 'AVAILABLE', currentHolderEmployeeId: null });
  const held = await prisma.account.count({ where: { id: fx.accounts.backup1.id, currentAssignmentId: fx.assignments.linked1 } });
  assert.equal(held, 1);

  // DoD evidence: the 409 body the card asks to see.
  console.log('[DoD] second handover with the same account:\n' + JSON.stringify(r.body, null, 2));
});

test('a GMAIL that is not flagged as a WhatsApp backup is refused with a keyed 409', async () => {
  const r = await handover('notbackup', { wa1BackupAccountId: fx.accounts.plain.id });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error.key, 'backupAccountNotBackup');
  assert.equal(r.body.error.params.identifier, fx.accounts.plain.identifier);
  assert.equal(r.body.error.details[0].path, 'wa1BackupAccountId');
});

test('a non-GMAIL account is refused with a keyed 409', async () => {
  const r = await handover('notgmail', { wa1BackupAccountId: fx.accounts.wa.id });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error.key, 'backupAccountNotEmail');
  assert.equal(r.body.error.params.kind, 'WHATSAPP');
  assert.equal(r.body.error.params.identifier, fx.accounts.wa.identifier);
});

test('an inactive backup account is refused with a keyed 409', async () => {
  const r = await handover('inactive', { wa1BackupAccountId: fx.accounts.inactive.id });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error.key, 'backupAccountInactive');
  assert.equal(r.body.error.params.identifier, fx.accounts.inactive.identifier);
});

test('an unknown account id is the usual 400 naming the field', async () => {
  const r = await handover('unknown', { wa1BackupAccountId: '00000000-0000-4000-8000-000000000000' });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.key, 'fieldDoesNotExist');
  assert.equal(r.body.error.details[0].path, 'wa1BackupAccountId');
});

test('a text-only handover keeps working: the address is stored, the link stays null', async () => {
  const email = `${ID_PREFIX}untracked@gmail.test`;
  const r = await handover('textonly', {}, { wa1BackupEmail: email });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.phoneDetail.wa1BackupEmail, email);
  assert.equal(r.body.data.phoneDetail.wa1BackupAccountId, null);
  assert.equal(r.body.data.phoneDetail.wa1BackupAccount, null);

  const form = await admin.req('GET', `/assignments/${r.body.data.id}/return-form`);
  assert.equal(form.body.data.out.wa1BackupEmail, email);
  assert.deepEqual(form.body.data.backupAccounts, { wa1: null, wa2: null });
});

test('the return releases BOTH linked accounts — they are free again', async () => {
  const [b2, b3] = [fx.accounts.backup2, fx.accounts.backup3];
  const r = await handover('both', { wa1BackupAccountId: b2.id, wa2BackupAccountId: b3.id });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.phoneDetail.wa1BackupAccountId, b2.id);
  assert.equal(r.body.data.phoneDetail.wa2BackupAccountId, b3.id);
  assert.equal(r.body.data.phoneDetail.wa2BackupEmail, b3.email, 'slot 2 mirrors its own account');

  const before = await prisma.account.findMany({ where: { id: { in: [b2.id, b3.id] } }, select: { currentAssignmentId: true } });
  assert.deepEqual(before.map((a) => a.currentAssignmentId), [r.body.data.id, r.body.data.id]);

  const ret = await admin.req('POST', `/assignments/${r.body.data.id}/return`, { body: {} });
  assert.equal(ret.status, 200, JSON.stringify(ret.body));
  assert.deepEqual(ret.body.data.backupAccounts, {
    wa1: { id: b2.id, identifier: b2.identifier, email: b2.email },
    wa2: { id: b3.id, identifier: b3.identifier, email: b3.email },
  });

  const after = await prisma.account.findMany({ where: { id: { in: [b2.id, b3.id] } }, select: { currentAssignmentId: true } });
  assert.deepEqual(after.map((a) => a.currentAssignmentId), [null, null], 'both linked accounts were released');

  // The returned handover keeps its link as history; the text columns are untouched.
  const detail = await admin.req('GET', `/assignments/${r.body.data.id}`);
  assert.equal(detail.body.data.status, 'RETURNED');
  assert.equal(detail.body.data.phoneDetail.wa1BackupAccountId, b2.id);
  assert.equal(detail.body.data.phoneDetail.wa1BackupEmail, b2.email);

  const free = await admin.req('GET', `/accounts?availableForBackup=1&q=${RUN}`);
  const ids = free.body.data.map((a) => a.id);
  assert.ok(ids.includes(b2.id) && ids.includes(b3.id), `both are offered again: ${JSON.stringify(ids)}`);
});

test('returning the first handover also frees its linked account', async () => {
  const ret = await admin.req('POST', `/assignments/${fx.assignments.linked1}/return`, { body: {} });
  assert.equal(ret.status, 200, JSON.stringify(ret.body));

  const b1 = fx.accounts.backup1;
  const row = await admin.req('GET', `/accounts/${b1.id}`);
  assert.equal(row.body.data.currentAssignmentId, null);
  assert.equal(row.body.data.currentAssignment, null);

  const free = await admin.req('GET', `/accounts?availableForBackup=1&q=${RUN}`);
  assert.ok(free.body.data.some((a) => a.id === b1.id), 'the released backup Gmail is offered again');

  // A fresh handover can now take it — the lock is gone, not just the guard.
  const again = await handover('relinked', { wa1BackupAccountId: b1.id });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.data.phoneDetail.wa1BackupEmail, b1.email);
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});
