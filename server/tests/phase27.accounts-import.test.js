'use strict';
/**
 * Phase 27 — the `accounts` sheet of the Excel import (template + preview + apply).
 *
 * The sheet carries the credentials the owner keeps for the phones: the Gmail backups, the WhatsApp numbers and the
 * Bitrix logins. Kind + Identifier is the database's unique key, so an import is an upsert on that pair; a password
 * is required for a NEW GMAIL / BITRIX / OTHER account and optional for an existing one (empty = keep it). A NEW
 * WHATSAPP row may also leave it empty — that account signs in by SMS (phase27.whatsapp-account.test.js covers it).
 * The password is plain text in
 * the workbook and encrypted on the way in — it must never appear in the preview, an apply result or an audit row.
 *
 * Talks to a RUNNING server over HTTP only (BASE_URL) and cleans its own rows through Prisma, so the file can be
 * run twice. Point it at your own server + scratch database, never at the dev server behind :4000 or handovers_dev:
 *
 *   createdb p27imp
 *   DATABASE_URL='postgresql://postgres@localhost:5432/p27imp?schema=public' npx prisma migrate deploy && npm run seed
 *   DATABASE_URL='…same…' LOGIN_RATE_LIMIT=1000 PORT=3172 node src/server.js &
 *   DATABASE_URL='…same…' BASE_URL=http://localhost:3172 node --test tests/phase27.accounts-import.test.js
 *
 * The suite sets its users' passwords on its own scratch database, so it does not need the SEED_*_PASSWORD values.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const argon2 = require('argon2');

const BASE = process.env.BASE_URL || '';
if (!BASE) throw new Error('phase27.accounts-import.test.js needs BASE_URL (your own server, e.g. http://localhost:3172)');
if (new URL(BASE).port === '4000') throw new Error('refusing to run against :4000 (the shared dev server) — start your own server on another port');

const DB_URL = process.env.DATABASE_URL || '';
if (!DB_URL) throw new Error('phase27.accounts-import.test.js needs DATABASE_URL (your own scratch database)');
if (/handovers_dev/.test(DB_URL)) throw new Error('refusing to write import rows on handovers_dev — use a scratch database');

const prisma = require('../src/db');
const { decrypt } = require('../src/utils/crypto');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/* ───────────────────────────── tiny API client ───────────────────────────── */

const PW = { admin: 'Admin#12345', manager: 'Manager#12345', 'tl.tr1': 'Leader#12345' };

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
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method: 'POST',
      headers: { Cookie: this.cookieHeader() },
      body: fd,
    });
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

/* ───────────────────────────── workbook helpers ───────────────────────────── */

const loadWb = async (buffer) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb;
};

/** Header texts of row 1 of a worksheet. */
function headersOf(ws) {
  const row = ws.getRow(1);
  const out = [];
  for (let i = 1; i <= row.cellCount; i += 1) out.push(row.getCell(i).text);
  return out;
}

/** Every non-empty cell of a worksheet, joined — for "does the readme say X" assertions. */
function sheetText(ws) {
  const parts = [];
  ws.eachRow((row) =>
    row.eachCell((cell) => {
      if (cell.type === ExcelJS.ValueType.Merge) return;
      if (cell.text) parts.push(cell.text);
    }),
  );
  return parts.join('\n');
}

/** A one-sheet workbook (named like the template's own sheet); headers + rows, no styling. */
async function makeWorkbook(headers, rows, sheetName = 'Accounts') {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  ws.getRow(1).values = headers;
  rows.forEach((row, i) => {
    ws.getRow(i + 2).values = row;
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function getTemplate(client, query) {
  const res = await fetch(`${BASE}/api/v1/import/template?${new URLSearchParams(query)}`, {
    headers: { Cookie: client.cookieHeader() },
  });
  return {
    status: res.status,
    headers: res.headers,
    buffer: res.status === 200 ? Buffer.from(await res.arrayBuffer()) : null,
    body: res.status === 200 ? null : await res.json().catch(() => null),
  };
}

/* ───────────────────────────── fixture ───────────────────────────── */

const RUN = Date.now().toString(36);
const PREFIX = `p27.imp.${RUN}.`; // every account this suite owns
const ident = (label) => `${PREFIX}${label}@gmail.test`;

const FX = {
  newGmail: ident('new1'),
  noPassGmail: ident('nopass'),
  existingGmail: ident('existing'),
  waNumber: `+9055500${String(Date.now()).slice(-5)}`,
  existingPassword: 'Old-Pass-27!',
  newPassword: 'New-Pass-27!',
  rotatedPassword: 'Rotated-Pass-27!',
  existingId: null,
};

const HEADERS = ['Kind*', 'Identifier*', 'Email', 'Password*', 'Subcategory', 'WhatsApp backup', 'Active', 'Notes'];

/** The 3-row file: new Gmail backup · existing Gmail with a new password · new Gmail with NO password (refused). */
async function accountsSheet() {
  return makeWorkbook(HEADERS, [
    // row 2 — a brand-new Gmail backup: Email empty, so it defaults to the identifier
    ['GMAIL', FX.newGmail, '', FX.newPassword, 'GMail for WhatsApp backup', 'yes', 'yes', 'created by the accounts import'],
    // row 3 — the seeded account, lower-case kind, a new password, backup flag and subcategory
    ['gmail', FX.existingGmail, FX.existingGmail, FX.rotatedPassword, 'GMail for WhatsApp backup', 'yes', '', ''],
    // row 4 — a brand-new GMAIL with no password: refused. Only a WHATSAPP row may leave the cell empty (it signs in
    // by SMS); see phase27.whatsapp-account.test.js for that half.
    ['GMAIL', FX.noPassGmail, '', '', 'GMail', 'no', '', ''],
  ]);
}

async function cleanup() {
  await prisma.account.deleteMany({ where: { identifier: { startsWith: PREFIX } } });
  await prisma.auditLog.deleteMany({ where: { action: 'accounts.import' } });
}

before(async () => {
  // The seed passwords come from SEED_*_PASSWORD, which this suite does not know: set known ones on the scratch
  // database (argon2id, the same parameters the seed uses).
  const hash = (p) => argon2.hash(p, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  for (const [username, password] of Object.entries(PW)) {
    await prisma.user.update({ where: { username }, data: { passwordHash: await hash(password) } });
  }
  await cleanup();

  // The existing Gmail the sheet's second row updates — created the way the app creates it, so its password is a
  // real encrypted payload.
  const admin = await as('admin');
  const created = await admin.req('POST', '/accounts', {
    body: {
      kind: 'GMAIL',
      identifier: FX.existingGmail,
      email: FX.existingGmail,
      password: FX.existingPassword,
      subcategory: 'GMail',
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  FX.existingId = created.body.data.id;
});

after(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/* ───────────────────────────── 1. template ───────────────────────────── */

test('GET /import/template?type=accounts — Accounts / readme / lists, the eight headers, the Kind lists', async () => {
  const a = await as('admin');
  const res = await getTemplate(a, { type: 'accounts', lang: 'en' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.headers.get('content-type'), /spreadsheetml\.sheet/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="handovers-accounts-template\.xlsx"/);

  const wb = await loadWb(res.buffer);
  const data = wb.getWorksheet('Accounts');
  const readme = wb.getWorksheet('readme');
  const lists = wb.getWorksheet('lists');
  assert.ok(data, 'the Accounts sheet');
  assert.ok(readme, 'the readme sheet');
  assert.ok(lists, 'the lists sheet');
  assert.equal(wb.getWorksheet('Data'), undefined, 'the accounts template has no Data sheet — it is named Accounts');

  assert.deepEqual(headersOf(data), HEADERS);
  // The grey example row is there and styled, so it cannot be mistaken for a data row.
  assert.equal(data.getRow(2).getCell(1).text, 'GMAIL');
  assert.equal(data.getRow(2).getCell(1).fill.fgColor.argb, 'FFF2F2F2');
  assert.equal(data.getRow(2).getCell(1).font.italic, true);

  // The Kind dropdown is fed by the lists sheet, and the yes/no columns have one too.
  const listText = sheetText(lists);
  for (const k of ['GMAIL', 'WHATSAPP', 'BITRIX', 'OTHER', 'yes', 'no']) assert.ok(listText.includes(k), `lists holds ${k}`);

  const text = sheetText(readme);
  assert.match(text, /Excel import — accounts/);
  assert.match(text, /Fill the "Accounts" sheet/);
  assert.match(text, /Password column is plain text in this file/);
  for (const label of HEADERS) assert.ok(text.includes(label), `the readme explains "${label}"`);
});

test('GET /import/template?type=accounts&lang=tr — the Turkish headers and readme', async () => {
  const a = await as('admin');
  const res = await getTemplate(a, { type: 'accounts', lang: 'tr' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const wb = await loadWb(res.buffer);
  assert.deepEqual(headersOf(wb.getWorksheet('Accounts')), [
    'Tür*',
    'Tanımlayıcı*',
    'E-posta',
    'Şifre*',
    'Alt kategori',
    'WhatsApp yedeği',
    'Aktif',
    'Notlar',
  ]);
  const text = sheetText(wb.getWorksheet('readme'));
  assert.match(text, /Excel içe aktarma — hesaplar/);
  assert.match(text, /"Accounts" sayfasını doldurun/);
  assert.ok(sheetText(wb.getWorksheet('lists')).includes('GMAIL'));
});

/* ───────────────────────────── 2. preview ───────────────────────────── */

test('POST /import/preview?type=accounts — create / update / error, and no password anywhere in the JSON', async () => {
  const a = await as('admin');
  const sheet = await accountsSheet();
  const r = await a.upload('/import/preview', sheet, { type: 'accounts' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { rows, columns, summary } = r.body.data;

  assert.deepEqual(columns.matched, HEADERS);
  assert.deepEqual(columns.unknown, []);
  assert.deepEqual(summary, { rows: 3, willCreate: 1, willUpdate: 1, willRestore: 0, errors: 1, skipped: 0 });
  assert.deepEqual(rows.map((x) => x.row), [2, 3, 4]);
  assert.deepEqual(rows.map((x) => x.action), ['create', 'update', 'error']);

  // Row 2 — create, Email defaults to the identifier, WhatsApp backup on.
  assert.equal(rows[0].values.kind, 'GMAIL');
  assert.equal(rows[0].values.identifier, FX.newGmail);
  assert.equal(rows[0].values.email, FX.newGmail);
  assert.equal(rows[0].values.isWhatsAppBackup, true);
  assert.equal(rows[0].values.isActive, true);
  assert.equal(rows[0].values.subcategory, 'GMail for WhatsApp backup');
  assert.equal(rows[0].values.notes, 'created by the accounts import');

  // Row 3 — update of the existing account: the account is named, the changed fields are listed (never a value),
  // and a lower-case kind still matches (the identifier compare ignores case too).
  assert.equal(rows[1].matchedBy, 'kind+identifier');
  assert.deepEqual(rows[1].account, {
    id: FX.existingId,
    kind: 'GMAIL',
    identifier: FX.existingGmail,
    email: FX.existingGmail,
    subcategory: 'GMail',
    isWhatsAppBackup: false,
    isActive: true,
  });
  assert.deepEqual([...rows[1].fields].sort(), ['isWhatsAppBackup', 'password', 'subcategory']);

  // Row 4 — a brand-new GMAIL with no password is refused: only a WHATSAPP row may leave it empty.
  assert.equal(rows[2].errors.length, 1, JSON.stringify(rows[2]));
  assert.equal(rows[2].errors[0].column, 'Password*');
  assert.equal(rows[2].errors[0].key, 'importAccountPasswordRequired');
  assert.match(rows[2].errors[0].message, /A new account needs its password/);

  // The password never leaves the server: no plaintext, no ciphertext, and no `password` key on a row's values.
  const json = JSON.stringify(r.body);
  for (const secret of [FX.newPassword, FX.rotatedPassword, FX.existingPassword, 'passwordEnc', 'v1:']) {
    assert.ok(!json.includes(secret), `the preview JSON must not contain "${secret}"`);
  }
  for (const row of rows) {
    assert.equal(Object.hasOwn(row.values, 'password'), false, JSON.stringify(row.values));
    assert.equal(Object.hasOwn(row, 'password'), false);
  }
});

test('POST /import/preview?type=accounts — a WHATSAPP row with "WhatsApp backup = yes" is a row error', async () => {
  const a = await as('admin');
  const sheet = await makeWorkbook(HEADERS, [
    ['WHATSAPP', FX.waNumber, '', 'Wa-Pass-27!', 'WhatsApp Business', 'yes', 'yes', ''],
  ]);
  const r = await a.upload('/import/preview', sheet, { type: 'accounts' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [row] = r.body.data.rows;
  assert.equal(row.action, 'error', JSON.stringify(row));
  assert.equal(row.errors.length, 1, JSON.stringify(row.errors));
  assert.equal(row.errors[0].column, 'WhatsApp backup');
  assert.equal(row.errors[0].key, 'importBackupNotGmail');
  assert.match(row.errors[0].message, /WhatsApp backup is only for a GMAIL account/);
  assert.equal(r.body.data.summary.willCreate, 0);
  assert.equal(r.body.data.summary.errors, 1);
});

/* ───────────────────────────── 3. apply ───────────────────────────── */

test('POST /import/apply?type=accounts — creates the Gmail backup, rotates the existing password, audits accounts.import', async () => {
  const a = await as('admin');
  const sheet = await accountsSheet();
  const r = await a.upload('/import/apply', sheet, { type: 'accounts' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.created, 1);
  assert.equal(r.body.data.updated, 1);
  assert.equal(r.body.data.restored, 0);
  assert.deepEqual(r.body.data.skipped, []);
  assert.deepEqual(r.body.data.errors.map((e) => e.row), [4]);
  assert.equal(r.body.data.errors[0].errors[0].key, 'importAccountPasswordRequired');

  const made = await prisma.account.findUnique({ where: { kind_identifier: { kind: 'GMAIL', identifier: FX.newGmail } } });
  assert.ok(made, 'the new Gmail account exists');
  assert.equal(made.email, FX.newGmail, 'a GMAIL account defaults its email to the identifier');
  assert.equal(made.isWhatsAppBackup, true);
  assert.equal(made.isActive, true);
  assert.equal(made.subcategory, 'GMail for WhatsApp backup');
  assert.equal(made.notes, 'created by the accounts import');
  assert.equal(made.assetId, null, 'an import never links an asset');
  assert.equal(made.currentAssignmentId, null, 'an import never touches assignments');
  assert.equal(decrypt(made.passwordEnc), FX.newPassword, 'the stored password decrypts to the sheet value');

  const existing = await prisma.account.findUnique({ where: { id: FX.existingId } });
  assert.equal(decrypt(existing.passwordEnc), FX.rotatedPassword, 'the existing account got the new password');
  assert.equal(existing.isWhatsAppBackup, true);
  assert.equal(existing.subcategory, 'GMail for WhatsApp backup');
  assert.equal(existing.isActive, true, 'an empty Active cell keeps the stored flag');

  const log = await prisma.auditLog.findFirst({ where: { action: 'accounts.import' }, orderBy: { createdAt: 'desc' } });
  assert.ok(log, 'the apply wrote its accounts.import audit row');
  assert.equal(log.targetType, 'Account');
  assert.equal(log.meta.type, 'accounts');
  assert.equal(log.meta.created, 1);
  assert.equal(log.meta.updated, 1);
  assert.equal(log.meta.skipped, 0);
  assert.equal(log.meta.errors, 1);
  assert.ok(!JSON.stringify(log.meta).includes(FX.newPassword), 'the audit row carries counts, never a password');
});

test('POST /import/apply?type=accounts — a second apply of the same file changes nothing (skip, no duplicate)', async () => {
  const a = await as('admin');
  const sheet = await accountsSheet();
  const r = await a.upload('/import/apply', sheet, { type: 'accounts' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.created, 0, JSON.stringify(r.body.data));
  assert.equal(r.body.data.updated, 0, JSON.stringify(r.body.data));
  assert.deepEqual(r.body.data.skipped.map((s) => s.row), [2, 3]);
  assert.match(r.body.data.skipped[0].reason, /nothing to change/);
  assert.match(r.body.data.skipped[1].reason, /nothing to change/);
  assert.deepEqual(r.body.data.errors.map((e) => e.row), [4]);

  assert.equal(await prisma.account.count({ where: { identifier: { startsWith: PREFIX } } }), 2, 'still two accounts, nothing duplicated');
  const made = await prisma.account.findUnique({ where: { kind_identifier: { kind: 'GMAIL', identifier: FX.newGmail } } });
  assert.equal(decrypt(made.passwordEnc), FX.newPassword, 'the password is still the sheet value');
});

/* ───────────────────────────── 4. who may import ───────────────────────────── */

test('the accounts sheet is ADMIN / MANAGER; assets stay ADMIN only; a team leader gets 403', async () => {
  const manager = await as('manager');
  const tpl = await getTemplate(manager, { type: 'accounts', lang: 'en' });
  assert.equal(tpl.status, 200, JSON.stringify(tpl.body));
  const preview = await manager.upload('/import/preview', await accountsSheet(), { type: 'accounts' });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));

  const assets = await getTemplate(manager, { type: 'assets' });
  assert.equal(assets.status, 403, 'the inventory import stays ADMIN only');

  const tl = await as('tl.tr1');
  const tlTpl = await getTemplate(tl, { type: 'accounts' });
  assert.equal(tlTpl.status, 403, JSON.stringify(tlTpl.body));
  assert.equal(tlTpl.body.error.code, 'FORBIDDEN');
  const tlPreview = await tl.upload('/import/preview', await accountsSheet(), { type: 'accounts' });
  assert.equal(tlPreview.status, 403, JSON.stringify(tlPreview.body));
});
