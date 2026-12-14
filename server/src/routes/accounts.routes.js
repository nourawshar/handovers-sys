'use strict';
const express = require('express');
const { z } = require('zod');
const prisma = require('../db');
const { asyncHandler, notFound, badRequest, conflict, forbidden, AppError, keyed } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const { validate } = require('../middleware/validate');
const { requireCapability } = require('../middleware/rbac');
const { paginationQuery, paginate, pageMeta, boolQuery } = require('../utils/pagination');
const { encrypt, decrypt } = require('../utils/crypto');
const { audit } = require('../services/audit.service');
const { upload, persistImages, removeFile } = require('../services/upload.service');

const router = express.Router();
// TEAM_LEADER has no access to accounts at all (§9: credentials ❌). MANAGER sees masked records.
const read = requireCapability('accounts:read');
const write = requireCapability('accounts:write');
const decryptCap = requireCapability('accounts:decrypt');

const idParams = z.object({ id: z.uuid() });
const kind = z.enum(['GMAIL', 'WHATSAPP', 'BITRIX', 'OTHER']);

/** Phase 27 BE-27 — `availableForBackup=1` as the card / the wizard's hook sends it (`true` / `0` / `false` too). */
const flagQuery = z
  .enum(['1', '0', 'true', 'false'], { error: 'Expected 1 or 0 (or true / false)' })
  .transform((v) => v === '1' || v === 'true');

const MASK = '••••••••';

/**
 * Phase 21 / BE-21A — the row the accounts screen needs to say WHO holds a login and since WHEN
 * (docs/PHASE_21_ACCOUNTS.md §1). `passwordEnc` is not here and never will be: the mask below stays the only password
 * the client ever sees.
 */
const publicSelect = {
  id: true, assetId: true, kind: true, subcategory: true, identifier: true, email: true,
  isWhatsAppBackup: true, isActive: true, currentAssignmentId: true, notes: true, createdAt: true, updatedAt: true,
  asset: { select: { id: true, code: true, name: true } },
  currentAssignment: {
    select: { id: true, assignmentCode: true, status: true, assignedAt: true, employee: { select: { id: true, fullName: true } } },
  },
  _count: { select: { photos: true } },
};

/**
 * The encrypted blob never leaves the server; clients only ever see a mask. `hasPassword` says whether a password
 * is really stored: a WHATSAPP account may legitimately have none (it signs in by SMS, the 2-step PIN is optional),
 * and those rows hold `encrypt('')` — the caller resolves that with hasStoredPassword() below.
 */
const shape = (a, hasPassword = true) => ({ ...a, password: MASK, hasPassword });

/** Does the stored payload hold a real password? Decrypting is the only honest answer, and it never leaves here. */
const storedHasPassword = (passwordEnc) => {
  try {
    return decrypt(passwordEnc) !== '';
  } catch {
    return true; // an unreadable payload is still a stored one — never report a password as absent
  }
};

/**
 * Phase 27 follow-up — `hasPassword` of ONE row. Only a WHATSAPP row is questioned (every other kind requires a
 * password, so `true` is a fact, not a guess) and only that row's blob is read.
 */
async function hasStoredPassword(row) {
  if (row.kind !== 'WHATSAPP') return true;
  const stored = await prisma.account.findUnique({ where: { id: row.id }, select: { passwordEnc: true } });
  return storedHasPassword(stored?.passwordEnc ?? '');
}

/** The list page: one extra read for the WHATSAPP rows of the page — never one query per row. */
async function whatsappHasPassword(rows) {
  const ids = rows.filter((r) => r.kind === 'WHATSAPP').map((r) => r.id);
  if (!ids.length) return new Map();
  const stored = await prisma.account.findMany({ where: { id: { in: ids } }, select: { id: true, passwordEnc: true } });
  return new Map(stored.map((s) => [s.id, storedHasPassword(s.passwordEnc)]));
}

/**
 * Phase 27 follow-up — a WhatsApp account IS a phone number, not a login: it signs in by SMS and only carries an
 * optional 2-step PIN, so `password` is optional for kind=WHATSAPP (an omitted one is stored as encrypt('')).
 * GMAIL / BITRIX / OTHER cannot log in without one, so the refine below keeps it required for them.
 */
const accountFields = {
  kind,
  subcategory: z.string().trim().max(100).nullish(),
  identifier: z.string().trim().min(1).max(200),
  email: z.email().max(200).nullish(),
  password: z.string().min(1).max(500).optional(),
  isWhatsAppBackup: z.boolean().default(false),
  isActive: z.boolean().default(true),
  assetId: z.uuid().nullish(),
  notes: z.string().trim().max(5000).nullish(),
};

const createBody = z
  .object(accountFields)
  .strict()
  .superRefine((v, ctx) => {
    if (v.kind !== 'WHATSAPP' && v.password === undefined) {
      ctx.addIssue({ code: 'custom', path: ['password'], message: 'Password is required for a GMAIL, BITRIX or OTHER account' });
    }
  });

const patchBody = z
  .object(accountFields)
  .strict()
  .partial()
  .extend({ email: z.email().max(200).nullable().optional(), subcategory: z.string().trim().max(100).nullable().optional(), assetId: z.uuid().nullable().optional(), notes: z.string().trim().max(5000).nullable().optional() });

async function assertAssetFree(assetId, exceptAccountId) {
  if (!assetId) return;
  if (!(await prisma.asset.findUnique({ where: { id: assetId }, select: { id: true } }))) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'assetId' });
  const used = await prisma.account.findUnique({ where: { assetId }, select: { id: true } });
  if (used && used.id !== exceptAccountId) throw keyed.conflict(K.assetLinkedToAccount);
}

/**
 * Phase 9 / P2 — `sort` + `order` on the list. The key is whitelisted (an unknown one is a 400 VALIDATION_ERROR that
 * names the allowed keys). Default = newest first, so the account that was just added is on page 1.
 * Phase 21 / BE-21A adds `inUse`, the key the accounts screen's Free / Assigned badge column sorts by.
 */
const SORT_KEYS = ['createdAt', 'identifier', 'email', 'kind', 'isActive', 'inUse'];
const sortQuery = {
  sort: z.enum(SORT_KEYS, { error: `Unknown sort key. Allowed: ${SORT_KEYS.join(', ')}` }).default('createdAt'),
  order: z.enum(['asc', 'desc'], { error: 'Invalid order. Allowed: asc, desc' }).default('desc'),
};

/**
 * Prisma orderBy for a sort key: the key itself, then a natural tie-break (the former default order, kind → identifier)
 * and ALWAYS `id` last, so rows with equal values page deterministically. Accounts without an email sort last either way.
 * `inUse` sorts on the assignment FK: free accounts (null) land last in both directions, so `desc` = assigned first.
 */
const orderByFor = (sort, dir) => [
  ...{
    createdAt: [{ createdAt: dir }],
    identifier: [{ identifier: dir }, { kind: 'asc' }],
    email: [{ email: { sort: dir, nulls: 'last' } }, { identifier: 'asc' }],
    kind: [{ kind: dir }, { identifier: 'asc' }],
    isActive: [{ isActive: dir }, { kind: 'asc' }, { identifier: 'asc' }],
    inUse: [{ currentAssignmentId: { sort: dir, nulls: 'last' } }, { kind: 'asc' }, { identifier: 'asc' }],
  }[sort],
  { id: 'asc' },
];

/**
 * Ids of the accounts whose email is the WhatsApp backup address (wa1 / wa2) of an ACTIVE phone assignment. The
 * assignment keeps that address as plain text (no foreign key), so the match is on the trimmed, lower-cased address.
 * Both sets are small (one row per active phone / per account), so this is done in memory rather than in raw SQL.
 */
async function backupInUseAccountIds() {
  const [details, accounts] = await Promise.all([
    prisma.phoneAssignmentDetail.findMany({
      where: { assignment: { status: 'ACTIVE' }, OR: [{ wa1BackupEmail: { not: null } }, { wa2BackupEmail: { not: null } }] },
      select: { wa1BackupEmail: true, wa2BackupEmail: true },
    }),
    prisma.account.findMany({ where: { email: { not: null } }, select: { id: true, email: true } }),
  ]);
  const used = new Set(details.flatMap((d) => [d.wa1BackupEmail, d.wa2BackupEmail]).filter(Boolean).map((e) => e.trim().toLowerCase()));
  return accounts.filter((a) => used.has(a.email.trim().toLowerCase())).map((a) => a.id);
}

/**
 * Handover history of an account: it was the Bitrix login of a phone handover, or the backup Gmail one of its
 * WhatsApp slots was linked to (Phase 27 BE-27). Such a row is never hard-deleted (the handover would lose its
 * link); it is deactivated instead.
 */
const historyCount = (row) =>
  row._count.phoneAssignmentDetails + row._count.wa1BackupDetails + row._count.wa2BackupDetails;

/**
 * Phase 21 / BE-21A — free vs assigned (docs/PHASE_21_ACCOUNTS.md §1). `assigned=free|assigned` is the explicit alias
 * of `inUse`, which stays for the clients that already send it. Filters AND like every other query parameter, so a
 * request that names both a value and its opposite matches nothing instead of silently picking one.
 */
function inUseWhere(f) {
  if (f.inUse === undefined && f.assigned === undefined) return {};
  const wantsAssigned = f.inUse === true || f.assigned === 'assigned';
  const wantsFree = f.inUse === false || f.assigned === 'free';
  if (wantsAssigned && wantsFree) return { AND: [{ currentAssignmentId: { not: null } }, { currentAssignmentId: null }] };
  return { currentAssignmentId: wantsAssigned ? { not: null } : null };
}

/**
 * Phase 21 / BE-21A — "held by this employee" and "held by someone in this room". Both read the employee of the
 * HOLDING assignment: an account follows its holder, so the assets list's seat rule does not apply here.
 */
const holderWhere = (f) => ({
  ...(f.employeeId && { employeeId: f.employeeId }),
  ...(f.roomId && { employee: { is: { roomId: f.roomId } } }),
});

router.get(
  '/',
  read,
  validate({
    query: z.object({
      ...paginationQuery,
      q: z.string().trim().max(100).optional(),
      kind: kind.optional(),
      identifier: z.string().trim().min(1).max(200).optional(),
      isActive: boolQuery.optional(),
      isWhatsAppBackup: boolQuery.optional(),
      /** Phase 27 BE-27 — true = the wizard's dropdown in one request: GMAIL + active + WhatsApp backup + free. */
      availableForBackup: flagQuery.optional(),
      inUse: boolQuery.optional(),
      /** true = email is the backup address of an ACTIVE WhatsApp handover; false = it is not. */
      backupInUse: boolQuery.optional(),
      /** Phase 21 / BE-21A — who holds it, what it is, and the explicit free/assigned alias of `inUse`. */
      employeeId: z.uuid().optional(),
      roomId: z.uuid().optional(),
      subcategory: z.string().trim().min(1).max(100).optional(),
      assigned: z.enum(['free', 'assigned']).optional(),
      ...sortQuery,
    }),
  }),
  asyncHandler(async (req, res) => {
    const f = req.validQuery;
    const backupIds = f.backupInUse === undefined ? null : await backupInUseAccountIds();
    const holder = f.employeeId || f.roomId ? holderWhere(f) : null;
    // Phase 27 BE-27 — `availableForBackup=1` is the wizard's dropdown in ONE request: GMAIL + active +
    // isWhatsAppBackup + free. It is expressed as an AND clause, never as overrides, so it can only narrow the
    // caller's other filters: `kind=WHATSAPP&availableForBackup=1` matches nothing instead of silently returning Gmails.
    const availableForBackup = f.availableForBackup
      ? [{ kind: 'GMAIL' }, { isActive: true }, { isWhatsAppBackup: true }, { currentAssignmentId: null }]
      : [];
    const inUse = inUseWhere(f);
    const and = [...availableForBackup, ...(inUse.AND ?? [])];
    const where = {
      ...(f.kind && { kind: f.kind }),
      ...(f.identifier && { identifier: f.identifier }),
      ...(f.subcategory && { subcategory: { equals: f.subcategory, mode: 'insensitive' } }),
      ...(f.isActive !== undefined && { isActive: f.isActive }),
      ...(f.isWhatsAppBackup !== undefined && { isWhatsAppBackup: f.isWhatsAppBackup }),
      ...(inUse.currentAssignmentId !== undefined && { currentAssignmentId: inUse.currentAssignmentId }),
      ...(and.length && { AND: and }),
      ...(holder && { currentAssignment: { is: holder } }),
      ...(backupIds && { id: f.backupInUse ? { in: backupIds } : { notIn: backupIds } }),
      ...(f.q && { OR: [{ identifier: { contains: f.q, mode: 'insensitive' } }, { email: { contains: f.q, mode: 'insensitive' } }, { subcategory: { contains: f.q, mode: 'insensitive' } }, { notes: { contains: f.q, mode: 'insensitive' } }] }),
    };
    const [total, rows] = await Promise.all([
      prisma.account.count({ where }),
      prisma.account.findMany({ where, select: publicSelect, orderBy: orderByFor(f.sort, f.order), ...paginate(f) }),
    ]);
    const hasPassword = await whatsappHasPassword(rows);
    res.json({ data: rows.map((r) => shape(r, hasPassword.get(r.id) ?? true)), meta: pageMeta(f, total) });
  }),
);

router.get(
  '/:id',
  read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const a = await prisma.account.findUnique({ where: { id: req.params.id }, select: { ...publicSelect, photos: { select: { id: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true } } } });
    if (!a) throw keyed.notFound(K.accountNotFound);
    res.json({ data: { ...shape(a, await hasStoredPassword(a)), photos: a.photos.map((p) => ({ ...p, url: `/api/v1/photos/${p.id}/file` })) } });
  }),
);

router.post(
  '/',
  write,
  validate({ body: createBody }),
  asyncHandler(async (req, res) => {
    const { password, ...rest } = req.body;
    await assertAssetFree(rest.assetId);
    // A WhatsApp account has no password: an omitted one is stored as an EMPTY encrypted payload — never a null
    // column, every other path decrypts this field (Phase 27 follow-up).
    const a = await prisma.account.create({ data: { ...rest, assetId: rest.assetId ?? null, passwordEnc: encrypt(password ?? '') }, select: publicSelect });
    await audit(req, 'account.create', 'Account', a.id, { kind: a.kind, identifier: a.identifier });
    res.status(201).json({ data: shape(a, await hasStoredPassword(a)) });
  }),
);

router.patch(
  '/:id',
  write,
  validate({ params: idParams, body: patchBody }),
  asyncHandler(async (req, res) => {
    const existing = await prisma.account.findUnique({ where: { id: req.params.id } });
    if (!existing) throw notFound('Account');
    const { password, ...rest } = req.body;
    if (rest.assetId !== undefined) await assertAssetFree(rest.assetId, existing.id);
    const a = await prisma.account.update({
      where: { id: existing.id },
      data: { ...rest, ...(password !== undefined && { passwordEnc: encrypt(password) }) },
      select: publicSelect,
    });
    await audit(req, password !== undefined ? 'account.password_change' : 'account.update', 'Account', a.id, { changes: Object.keys(req.body).filter((k) => k !== 'password') });
    res.json({ data: shape(a, await hasStoredPassword(a)) });
  }),
);

router.delete(
  '/:id',
  write,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const a = await prisma.account.findUnique({ where: { id: req.params.id }, include: { photos: true, _count: { select: { phoneAssignmentDetails: true, wa1BackupDetails: true, wa2BackupDetails: true } } } });
    if (!a) throw keyed.notFound(K.accountNotFound);
    if (a.currentAssignmentId) throw keyed.conflict(K.accountInUse);
    if (historyCount(a)) {
      await prisma.account.update({ where: { id: a.id }, data: { isActive: false } }); // history must not break
      await audit(req, 'account.deactivate', 'Account', a.id);
      return res.json({ data: { id: a.id, softDeleted: true, isActive: false } });
    }
    await prisma.account.delete({ where: { id: a.id } });
    await Promise.all(a.photos.map((p) => removeFile(p.path)));
    await audit(req, 'account.delete', 'Account', a.id, { identifier: a.identifier });
    res.status(204).end();
  }),
);

/** Admin only, every call is audited. */
router.get(
  '/:id/decrypt',
  decryptCap,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const a = await prisma.account.findUnique({ where: { id: req.params.id }, select: { id: true, kind: true, identifier: true, email: true, passwordEnc: true } });
    if (!a) throw keyed.notFound(K.accountNotFound);
    let password;
    try {
      password = decrypt(a.passwordEnc);
    } catch {
      throw new AppError(500, 'DECRYPT_FAILED', errorText(K.decryptFailed), undefined, { key: K.decryptFailed });
    }
    await audit(req, 'account.decrypt', 'Account', a.id, { identifier: a.identifier });
    res.set('Cache-Control', 'no-store');
    res.json({ data: { id: a.id, kind: a.kind, identifier: a.identifier, email: a.email, password } });
  }),
);

router.post(
  '/:id/photos',
  write,
  validate({ params: idParams }),
  upload.array('photos', 10),
  asyncHandler(async (req, res) => {
    const a = await prisma.account.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!a) throw keyed.notFound(K.accountNotFound);
    if (!req.files?.length) throw keyed.badRequest(K.noImagesUploaded);
    const saved = await persistImages(req.files, 'accounts');
    const photos = await prisma.$transaction(
      saved.map((s) => prisma.photo.create({ data: { ...s, type: 'GENERAL', accountId: a.id, uploadedById: req.user.id }, select: { id: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true } })),
    ).catch(async (e) => {
      await Promise.all(saved.map((s) => removeFile(s.path)));
      throw e;
    });
    await audit(req, 'account.photo.upload', 'Account', a.id, { count: photos.length });
    res.status(201).json({ data: photos.map((p) => ({ ...p, url: `/api/v1/photos/${p.id}/file` })) });
  }),
);

/* ─────────────── Phase 21 / BE-21A — bulk active / backup / delete ───────────────
 * docs/PHASE_21_ACCOUNTS.md §1. Every endpoint answers one row per requested id and can never fail the whole batch: an
 * unknown id, a flag that is already in the requested state and a refused delete all become `skipped` rows with a
 * human reason. Nothing is ever cascaded — no handover is closed and no assignment row is touched; deleting an account
 * removes that account row (and its own photos), nothing else.
 *
 * MANAGER may bulk-edit accounts (owner decision, Phase 21) while `accounts:write` stays ADMIN-only for the
 * single-record routes. TEAM_LEADER / CALL_CENTER_MANAGER are refused here exactly as they are on the whole page:
 * `accounts:read` — and therefore every credentials screen — is ADMIN/MANAGER only (README §9).
 */
const BULK_ROLES = ['ADMIN', 'MANAGER'];
const mayBulk = (req, res, next) => (BULK_ROLES.includes(req.user?.role) ? next() : next(forbidden()));

/** 1..100 ids — the same cap as every other bulk endpoint (assignments, assets, employees, purge). */
const bulkIds = z.array(z.uuid()).min(1).max(100);
const bulkActiveBody = z.object({ ids: bulkIds, isActive: z.boolean() }).strict();
const bulkBackupBody = z.object({ ids: bulkIds, isWhatsAppBackup: z.boolean() }).strict();
const bulkDeleteBody = z.object({ ids: bulkIds }).strict();

/** Skip reasons are the API's own wording (English, human) — the UI translates around them. */
const REASON_NOT_FOUND = 'not found';
const REASON_UNCHANGED = 'unchanged';
const REASON_NOT_EMAIL = 'not an email account';

/**
 * POST /accounts/bulk/active { ids, isActive } -> { data: { updated: [identifier], skipped: [{ id, identifier, reason }] } }
 * Only the flag changes; an account already in the requested state is `unchanged` (so a duplicated id is one update).
 */
router.post(
  '/bulk/active',
  mayBulk,
  validate({ body: bulkActiveBody }),
  asyncHandler(async (req, res) => {
    const { ids, isActive } = req.body;
    const rows = await prisma.account.findMany({ where: { id: { in: ids } }, select: { id: true, identifier: true, isActive: true } });
    const byId = new Map(rows.map((r) => [r.id, r]));

    const updated = [];
    const skipped = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ id, identifier: null, reason: REASON_NOT_FOUND });
        continue;
      }
      if (row.isActive === isActive) {
        skipped.push({ id, identifier: row.identifier, reason: REASON_UNCHANGED });
        continue;
      }
      try {
        await prisma.account.update({ where: { id }, data: { isActive } });
        updated.push(row.identifier);
        await audit(req, 'account.bulkActive', 'Account', id, { identifier: row.identifier, from: row.isActive, to: isActive });
        row.isActive = isActive; // a duplicated id in the same call is then `unchanged`, not a second update
      } catch (e) {
        skipped.push({ id, identifier: row.identifier, reason: e.code === 'P2025' ? REASON_NOT_FOUND : 'could not update' });
      }
    }

    // Summary row next to the per-account rows above (employee.bulkStatus / assignment.bulkReturn do the same).
    await audit(req, 'account.bulkActive.summary', 'Account', null, { ids, requested: ids.length, isActive, updated: updated.length, skipped });
    res.json({ data: { updated, skipped } });
  }),
);

/**
 * POST /accounts/bulk/backup { ids, isWhatsAppBackup } -> same shape.
 * The flag only means something for a GMAIL account: every other kind is skipped `not an email account`.
 */
router.post(
  '/bulk/backup',
  mayBulk,
  validate({ body: bulkBackupBody }),
  asyncHandler(async (req, res) => {
    const { ids, isWhatsAppBackup } = req.body;
    const rows = await prisma.account.findMany({
      where: { id: { in: ids } },
      select: { id: true, identifier: true, kind: true, isWhatsAppBackup: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));

    const updated = [];
    const skipped = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ id, identifier: null, reason: REASON_NOT_FOUND });
        continue;
      }
      if (row.kind !== 'GMAIL') {
        skipped.push({ id, identifier: row.identifier, reason: REASON_NOT_EMAIL });
        continue;
      }
      if (row.isWhatsAppBackup === isWhatsAppBackup) {
        skipped.push({ id, identifier: row.identifier, reason: REASON_UNCHANGED });
        continue;
      }
      try {
        await prisma.account.update({ where: { id }, data: { isWhatsAppBackup } });
        updated.push(row.identifier);
        await audit(req, 'account.bulkBackup', 'Account', id, { identifier: row.identifier, from: row.isWhatsAppBackup, to: isWhatsAppBackup });
        row.isWhatsAppBackup = isWhatsAppBackup;
      } catch (e) {
        skipped.push({ id, identifier: row.identifier, reason: e.code === 'P2025' ? REASON_NOT_FOUND : 'could not update' });
      }
    }

    await audit(req, 'account.bulkBackup.summary', 'Account', null, { ids, requested: ids.length, isWhatsAppBackup, updated: updated.length, skipped });
    res.json({ data: { updated, skipped } });
  }),
);

/**
 * POST /accounts/bulk/delete { ids } -> { data: { deleted: [identifier], skipped: [{ id, identifier, reason }] } }
 * An account row is only removed when nothing holds it and no handover ever used it. The two refusals, in the order
 * they are checked:
 *   - held right now  -> "assigned to <employee> — return the handover first" (the assignment latest state is read, not written)
 *   - handover history -> "used in a handover — set it inactive instead" (a returned phone handover keeps its Bitrix account)
 * A refused row stays in the database untouched — the route never deactivates it behind the caller's back.
 */
router.post(
  '/bulk/delete',
  mayBulk,
  validate({ body: bulkDeleteBody }),
  asyncHandler(async (req, res) => {
    const { ids } = req.body;
    const rows = await prisma.account.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        identifier: true,
        currentAssignmentId: true,
        currentAssignment: { select: { employee: { select: { fullName: true } } } },
        _count: { select: { phoneAssignmentDetails: true, wa1BackupDetails: true, wa2BackupDetails: true } },
        photos: { select: { path: true } },
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));

    const deleted = [];
    const skipped = [];
    const photoPaths = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ id, identifier: null, reason: REASON_NOT_FOUND });
        continue;
      }
      if (row.currentAssignmentId) {
        const holder = row.currentAssignment?.employee?.fullName ?? 'an employee';
        skipped.push({ id, identifier: row.identifier, reason: `assigned to ${holder} — return the handover first` });
        continue;
      }
      if (row._count.phoneAssignmentDetails + row._count.wa1BackupDetails + row._count.wa2BackupDetails > 0) {
        skipped.push({ id, identifier: row.identifier, reason: 'used in a handover — set it inactive instead' });
        continue;
      }
      try {
        await prisma.account.delete({ where: { id } });
        deleted.push(row.identifier);
        photoPaths.push(...row.photos.map((p) => p.path));
        await audit(req, 'account.bulkDelete', 'Account', id, { identifier: row.identifier });
        byId.delete(id); // a duplicated id in the same call is then `not found`
      } catch (e) {
        // Someone bound the row between the reads above and the delete, or it was already gone: skipped, never 500.
        skipped.push({ id, identifier: row.identifier, reason: e.code === 'P2025' ? REASON_NOT_FOUND : 'could not delete — still referenced' });
      }
    }
    await Promise.all(photoPaths.map((p) => removeFile(p))); // same as the single delete: the row's own files go with it

    await audit(req, 'account.bulkDelete.summary', 'Account', null, { ids, requested: ids.length, deleted: deleted.length, skipped });
    res.json({ data: { deleted, skipped } });
  }),
);

module.exports = router;
