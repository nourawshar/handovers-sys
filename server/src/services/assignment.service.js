'use strict';

const prisma = require('../db');
const { conflict, badRequest, keyed, fieldError } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const { encrypt } = require('../utils/crypto');

/** BE-1 — Assignment creation + listing + detail (phone wizard persistence layer).
 * Owns the create-and-activate transaction, the dual-active guard, the handover
 * snapshot builder, and the generic DRAFT → ACTIVE activation path (shared with the
 * phone wizard and reused by Phase-3/4 "other types").
 */

/** Default expected return = assignedAt + 1 month (assumption A2 / README §8). */
const DEFAULT_RETURN_MONTHS = 1;

/** Next human-friendly assignment code, e.g. A-000042 (per-prefix PostgreSQL sequence).
 * Assignment codes use the single-letter prefix "A" (contract §7.1), which the asset
 * code generator rejects (it requires 2–5 letters), so this is its own sequence.
 */
async function nextAssignmentCode(tx = prisma) {
  const seq = 'assignment_code_seq';
  await tx.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS "${seq}" START 1`);
  const [{ n }] = await tx.$queryRawUnsafe(`SELECT nextval('${seq}')::int AS n`);
  return `A-${String(n).padStart(6, 0)}`;
}

/** Transaction-scoped advisory locks on `${scope}:${key}`, always taken in sorted order (so concurrent
 * requests can never deadlock on lock order). The lock is released at COMMIT/ROLLBACK; outside a
 * transaction it is a no-op. Used to serialise handovers that touch the same asset or phone number:
 * the loser then reads the winner's committed state and gets a precise 409. */
async function lockKeys(tx, scope, keys) {
  for (const key of [...new Set(keys.filter(Boolean))].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${scope}:${key}`}))`;
  }
}

/** Assert that every given asset can be handed over right now (dual-active guard, contract §7.3/§7.6).
 * An asset is free only when ALL of these hold — otherwise a 409 CONFLICT names the first offender,
 * its status, its holder and (if any) the active assignment:
 *   - status is AVAILABLE (so IN_REPAIR / DISPOSED / ASSIGNED / RETURNED are refused — QA F-09),
 *   - it has no current holder (an asset left ASSIGNED by a return with missing items has no active
 *     item but is still held — QA F-03),
 *   - it is not part of another ACTIVE (or DRAFT-reserved) assignment.
 * Ids that do not exist are skipped here: the callers report those as a field-specific 400.
 * @param {string[]} assetIds
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string} [excludeAssignmentId] skip items belonging to this assignment (its own DRAFT-reserved items)
 */
async function assertAssetsFree(assetIds, tx = prisma, excludeAssignmentId) {
  const unique = [...new Set(assetIds.filter(Boolean))];
  if (!unique.length) return;
  await lockKeys(tx, 'handover-asset', unique);
  const assets = await tx.asset.findMany({
    where: { id: { in: unique } },
    select: { id: true, code: true, name: true, status: true, currentHolderEmployeeId: true, currentHolder: { select: { id: true, fullName: true } } },
  });
  const activeItems = await tx.assignmentItem.findMany({
    where: { assetId: { in: unique }, isActive: true, ...(excludeAssignmentId ? { assignmentId: { not: excludeAssignmentId } } : {}) },
    select: { assetId: true, assignment: { select: { assignmentCode: true } } },
  });
  const byId = new Map(assets.map((a) => [a.id, a]));
  const assignmentCodeByAsset = new Map(activeItems.map((i) => [i.assetId, i.assignment.assignmentCode]));
  for (const id of unique) {
    const asset = byId.get(id);
    if (!asset) continue;
    const assignmentCode = assignmentCodeByAsset.get(id) ?? null;
    if (asset.status === 'AVAILABLE' && !asset.currentHolderEmployeeId && !assignmentCode) continue;
    const why = [`status ${asset.status}`];
    if (asset.currentHolder) why.push(`held by ${asset.currentHolder.fullName}`);
    if (assignmentCode) why.push(`in active assignment ${assignmentCode}`);
    throw conflict(
      errorText(K.assetUnavailable, { assetCode: asset.code, name: asset.name, why: why.join(', ') }),
      {
        assetId: asset.id,
        assetCode: asset.code,
        status: asset.status,
        heldBy: asset.currentHolder ?? null,
        assignmentCode,
      },
      { key: K.assetUnavailable, params: { assetCode: asset.code, name: asset.name, why: why.join(', ') } },
    );
  }
}

/** Hand the assets over: ASSIGNED + holder (+ room). The UPDATE is a compare-and-swap on the free state
 * (AVAILABLE and unheld), so two concurrent handovers of one asset can never both win: the loser matches
 * fewer rows than expected and the whole transaction rolls back with a 409.
 * @param {string[]} assetIds distinct asset ids
 */
/**
 * Where an asset physically sits once it is handed over: the seat's room when the work identity has one,
 * otherwise the employee's own room. Returns null when neither is known, in which case the asset keeps
 * its current room (flipAssetsToAssigned only writes roomId when it is given).
 *
 * Before this, only the seat's room was used, so a phone handed over WITHOUT a room-bearing seat stayed
 * in whatever room it was stocked in — the IT drawer — while the employee carrying it sat in TR1.
 */
async function roomForAssignment(tx, employeeId, workIdentityId) {
  if (workIdentityId) {
    const seat = await tx.workIdentity.findUnique({ where: { id: workIdentityId }, select: { roomId: true } });
    if (seat?.roomId) return seat.roomId;
  }
  if (!employeeId) return null;
  const emp = await tx.employee.findUnique({ where: { id: employeeId }, select: { roomId: true } });
  return emp?.roomId ?? null;
}

async function flipAssetsToAssigned(tx, assetIds, employeeId, roomId) {
  const res = await tx.asset.updateMany({
    where: { id: { in: assetIds }, status: 'AVAILABLE', currentHolderEmployeeId: null },
    data: { status: 'ASSIGNED', currentHolderEmployeeId: employeeId, ...(roomId ? { roomId } : {}) },
  });
  if (res.count !== assetIds.length) {
    throw conflict('An asset was handed over to someone else while this request was being processed; reload and try again');
  }
}

/** Load assets by id with their category (+ parent category), keyed by id. */
async function loadAssetsById(tx, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await tx.asset.findMany({
    where: { id: { in: unique } },
    select: {
      id: true, code: true, name: true,
      category: { select: { name: true, parent: { select: { name: true } } } },
    },
  });
  return new Map(rows.map((r) => [r.id, r]));
}

/** True when the asset's category — or its parent category — is called `name` (case-insensitive). */
function inCategory(asset, name) {
  const wanted = name.trim().toLowerCase();
  return [asset.category?.name, asset.category?.parent?.name].some((n) => typeof n === 'string' && n.trim().toLowerCase() === wanted);
}

/** Phone-wizard slot → the category the asset in that slot must belong to (QA F-10). */
const PHONE_PART_CATEGORIES = [
  ['sim1AssetId', 'SIM Cards'],
  ['sim2AssetId', 'SIM Cards'],
  ['chargerCableAssetId', 'Charger Cables'],
  ['chargerAdapterAssetId', 'Charger Adapters'],
];

/** The SIM / charger assets of a phone handover must exist and sit in the matching category.
 * Throws 400 (never a Prisma FK 409) naming the offending field. */
async function assertPhonePartsValid(body, tx = prisma) {
  const found = await loadAssetsById(tx, PHONE_PART_CATEGORIES.map(([field]) => body[field]));
  for (const [field, categoryName] of PHONE_PART_CATEGORIES) {
    const id = body[field];
    if (!id) continue;
    const asset = found.get(id);
    if (!asset) throw keyed.badRequest(K.fieldDoesNotExist, { field });
    if (!inCategory(asset, categoryName)) {
      throw keyed.badRequest(K.assetCategoryMismatch, { field, category: categoryName, assetCode: asset.code, assetCategory: asset.category?.name });
    }
  }
}

/** Assert that none of the given account ids is currently bound to an ACTIVE assignment.
 * Throws 409 CONFLICT on the first offender (dual-active guard for accounts, §7.6). The conflict carries
 * `details: [{ path, message, assignmentCode }]` (Phase 10 C9) so the wizard can highlight the field that
 * names the taken account (`path` is the request field, e.g. `bitrixAccountId`).
 * NOTE: This only checks actual account IDs (Bitrix). WhatsApp identifiers (wa1:/wa2:)
 * are checked separately by the route handler because they are not UUIDs.
 * @param {string[]} accountIds - Actual account IDs (UUIDs)
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string} [path] request field the ids come from — reported in `details`
 */
async function assertAccountsFree(accountIds, tx = prisma, path = 'bitrixAccountId') {
  const unique = [...new Set(accountIds.filter(Boolean))];
  if (!unique.length) return;
  const used = await tx.account.findFirst({
    where: { id: { in: unique }, currentAssignmentId: { not: null } },
    select: { id: true, identifier: true, currentAssignment: { select: { assignmentCode: true, status: true } } },
  });
  if (used) {
    const assignmentCode = used.currentAssignment?.assignmentCode ?? null;
    const params = { identifier: used.identifier, assignmentCode: assignmentCode ?? '(unknown)' };
    throw conflict(errorText(K.accountInUseByAssignment, params), [
      fieldError(path, K.accountInUseByAssignment, params, { assignmentCode }),
    ], { key: K.accountInUseByAssignment, params });
  }
}

/** The request fields that carry a WhatsApp backup e-mail, in report order. */
const BACKUP_EMAIL_SLOTS = ['wa1BackupEmail', 'wa2BackupEmail'];

/** Phase 27 BE-27 — the request fields that carry a WhatsApp backup ACCOUNT (a real Account row) and the text
 *  column each one is mirrored into. */
const BACKUP_ACCOUNT_SLOTS = [
  { idField: 'wa1BackupAccountId', emailField: 'wa1BackupEmail' },
  { idField: 'wa2BackupAccountId', emailField: 'wa2BackupEmail' },
];

/**
 * Validate the optional linked WhatsApp backup accounts of a phone handover (Phase 27 BE-27) and work out the
 * address each one contributes. A backup account is usable only when ALL of these hold — otherwise a 409 names the
 * account (and, when it is held, the assignment that holds it), with the request field in `details[].path`:
 *   - it exists (400 naming the field, like every other unknown id),
 *   - its kind is GMAIL, it is active, and it is flagged isWhatsAppBackup,
 *   - no assignment holds it right now (currentAssignmentId is null).
 * Concurrent handovers naming the same account serialise on an advisory lock, so the loser reads the winner's
 * committed row and gets the same 409 instead of both passing the check.
 *
 * The account's own address is what the text column gets: `email`, else `identifier` (a GMAIL row's identifier is
 * its address) — the receipt / Excel export / report read that column and must never disagree with the link.
 *
 * @param {{ wa1BackupAccountId?: string|null, wa2BackupAccountId?: string|null }} body
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @returns {Promise<{ linked: Array<{ id: string, idField: string, emailField: string }>, emails: Object }>}
 *   `emails` holds the mirrored address under the text column it belongs to (only for the slots that were given).
 */
async function resolveBackupAccounts(body, tx = prisma) {
  const wanted = BACKUP_ACCOUNT_SLOTS.map((slot) => ({ ...slot, id: body[slot.idField] })).filter((slot) => slot.id);
  if (!wanted.length) return { linked: [], emails: {} };

  const ids = wanted.map((slot) => slot.id);
  if (new Set(ids).size !== ids.length) throw badRequest('The same account cannot back both WhatsApp slots of a phone handover');
  await lockKeys(tx, 'handover-backup-account', ids);

  const rows = await tx.account.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, kind: true, identifier: true, email: true, isActive: true, isWhatsAppBackup: true, currentAssignmentId: true,
      currentAssignment: { select: { assignmentCode: true } },
    },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));

  const linked = [];
  const emails = {};
  for (const slot of wanted) {
    const account = byId.get(slot.id);
    if (!account) {
      throw keyed.badRequest(K.fieldDoesNotExist, { field: slot.idField }, [fieldError(slot.idField, K.fieldDoesNotExist, { field: slot.idField })]);
    }
    if (account.kind !== 'GMAIL') {
      const params = { identifier: account.identifier, kind: account.kind };
      throw keyed.conflict(K.backupAccountNotEmail, params, [fieldError(slot.idField, K.backupAccountNotEmail, params)]);
    }
    if (!account.isActive) {
      const params = { identifier: account.identifier };
      throw keyed.conflict(K.backupAccountInactive, params, [fieldError(slot.idField, K.backupAccountInactive, params)]);
    }
    if (!account.isWhatsAppBackup) {
      const params = { identifier: account.identifier };
      throw keyed.conflict(K.backupAccountNotBackup, params, [fieldError(slot.idField, K.backupAccountNotBackup, params)]);
    }
    if (account.currentAssignmentId) {
      const assignmentCode = account.currentAssignment?.assignmentCode ?? null;
      const params = { identifier: account.identifier, assignmentCode: assignmentCode ?? '(unknown)' };
      throw keyed.conflict(K.accountInUseByAssignment, params, [
        fieldError(slot.idField, K.accountInUseByAssignment, params, { assignmentCode }),
      ]);
    }
    emails[slot.emailField] = account.email ?? account.identifier;
    linked.push({ id: account.id, idField: slot.idField, emailField: slot.emailField });
  }
  return { linked, emails };
}

/** Assert that the backup e-mail(s) of a phone handover are not already taken (Phase 10 C9): a
 * `wa1BackupEmail` / `wa2BackupEmail` must not be the backup address of another ACTIVE assignment, and it must not
 * be the identifier of a WHATSAPP account that an ACTIVE assignment currently holds. Before this the only
 * double-booking guard was the Bitrix account / phone numbers, so one Gmail address could back two live handovers.
 *
 * Addresses are compared trimmed + case-insensitively (the same rule the accounts list uses for `backupInUse`).
 * Concurrent handovers naming the same address serialise on an advisory lock, so the loser sees the winner's
 * committed row instead of both passing the check. Throws 409 with
 * `details: [{ path: 'wa1BackupEmail'|'wa2BackupEmail', message, assignmentCode }]`.
 * @param {{ wa1BackupEmail?: string|null, wa2BackupEmail?: string|null }} body
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 */
async function assertBackupEmailFree(body, tx = prisma) {
  const wanted = BACKUP_EMAIL_SLOTS
    .map((path) => ({ path, email: typeof body[path] === 'string' ? body[path].trim() : '' }))
    .filter((slot) => slot.email);
  if (!wanted.length) return;
  await lockKeys(tx, 'handover-backup-email', wanted.map((slot) => slot.email.toLowerCase()));

  const live = { status: 'ACTIVE' };
  const sameEmail = wanted.flatMap(({ email }) => [
    { wa1BackupEmail: { equals: email, mode: 'insensitive' } },
    { wa2BackupEmail: { equals: email, mode: 'insensitive' } },
  ]);

  // 1) The address is the WhatsApp backup of another ACTIVE phone assignment.
  const details = await tx.phoneAssignmentDetail.findMany({
    where: { assignment: live, OR: sameEmail },
    select: { wa1BackupEmail: true, wa2BackupEmail: true, assignment: { select: { assignmentCode: true } } },
  });
  for (const { path, email } of wanted) {
    const hit = details.find((d) => [d.wa1BackupEmail, d.wa2BackupEmail].some((v) => typeof v === 'string' && v.trim().toLowerCase() === email.toLowerCase()));
    if (hit) {
      const assignmentCode = hit.assignment.assignmentCode;
      const params = { email, assignmentCode };
      throw conflict(errorText(K.backupEmailInUse, params), [
        fieldError(path, K.backupEmailInUse, params, { assignmentCode }),
      ], { key: K.backupEmailInUse, params });
    }
  }

  // 2) The address is the identifier of a WhatsApp ACCOUNT an ACTIVE assignment holds (the account is bound, so
  //    reusing its login as somebody else's backup address would double-book it).
  const account = await tx.account.findFirst({
    where: { kind: 'WHATSAPP', currentAssignment: live, OR: wanted.map(({ email }) => ({ identifier: { equals: email, mode: 'insensitive' } })) },
    select: { identifier: true, currentAssignment: { select: { assignmentCode: true } } },
  });
  if (account) {
    const assignmentCode = account.currentAssignment?.assignmentCode ?? null;
    const slot = wanted.find(({ email }) => email.toLowerCase() === account.identifier.trim().toLowerCase()) ?? wanted[0];
    const params = { email: slot.email, assignmentCode: assignmentCode ?? '(unknown)' };
    throw conflict(errorText(K.backupEmailIsWhatsappAccount, params), [
      fieldError(slot.path, K.backupEmailIsWhatsappAccount, params, { assignmentCode }),
    ], { key: K.backupEmailIsWhatsappAccount, params });
  }
}

/** DepartmentTeam.type of the call-center department — the flag the API exposes per department (`isCallCenter` on the
 * client is derived from it). The name is NOT the flag: a renamed call-center department keeps the type. */
const CALL_CENTER_DEPARTMENT = 'CALLCENTER';

/**
 * Phase 10 C5 — a Call Center employee may only be handed assets at a NAMED seat (a work identity): without one the
 * handover is silently recorded in the employee's real name and drops out of the seat tracking. The seat-name rule
 * also cannot be left to the client's department dropdown (a Call Center employee assigned under an IT department
 * used to skip it), so the server judges it from the employee record.
 *
 * The department the handover happens under is the caller's override when the request declares one
 * (`departmentTeamId`), else the employee's own department. The seat is required when that department is the call
 * center one. A deliberate override to a non-call-center department lifts the requirement.
 *
 * A request is only judged when it DECLARES how it is scoped — a `departmentTeamId` override, or an explicit
 * `workIdentity: null` ("looked, there is no seat"). A request that says nothing keeps the pre-Phase-10 behaviour:
 * every existing client (and the whole Phase 1–9 suite) creates call-center handovers without a seat. The Phase 10
 * wizard is the client that opts in; see the BE-1 handoff note about `assignments.routes.js` (the strict bodies there
 * do not accept `departmentTeamId` yet, so today the wizard's marker is `workIdentity: null`).
 *
 * @param {{ employeeId: string, workIdentityId?: string|null, workIdentity?: { name?: string }|null, departmentTeamId?: string|null }} body
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 */
async function assertSeatNameAvailable(body, tx = prisma) {
  const hasSeat = Boolean(body.workIdentityId) || Boolean(String(body.workIdentity?.name ?? '').trim());
  if (hasSeat) return;
  const declaresNoSeat = Object.prototype.hasOwnProperty.call(body, 'workIdentity') && body.workIdentity == null;
  if (!body.departmentTeamId && !declaresNoSeat) return; // nothing declared — old client, old behaviour

  const employee = await tx.employee.findUnique({
    where: { id: body.employeeId },
    select: { fullName: true, departmentTeam: { select: { id: true, name: true, type: true } } },
  });
  if (!employee) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'employeeId' });

  let department = employee.departmentTeam;
  if (body.departmentTeamId && body.departmentTeamId !== department?.id) {
    department = await tx.departmentTeam.findUnique({ where: { id: body.departmentTeamId }, select: { id: true, name: true, type: true } });
    if (!department) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'departmentTeamId' });
  }
  if (department?.type !== CALL_CENTER_DEPARTMENT) return; // a non-call-center department (the override) needs no seat

  const params = { employee: employee.fullName };
  throw badRequest(errorText(K.seatNameRequired, params), [fieldError('workIdentity.name', K.seatNameRequired, params)], {
    key: K.seatNameRequired,
    params,
  });
}

/** Assert that the given IMEI is not already assigned to an ACTIVE phone assignment.
 * The IMEI lives on the phone's PhoneDetail; a phone already in an ACTIVE assignment
 * is caught by assertAssetsFree, but the IMEI is checked explicitly for clarity.
 * @param {string} imei
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 */
async function assertImeiFree(imei, tx = prisma) {
  if (!imei) return;
  const phone = await tx.phoneDetail.findUnique({ where: { imei }, select: { assetId: true } });
  if (!phone) return;
  const active = await tx.assignmentItem.findFirst({ where: { assetId: phone.assetId, isActive: true }, select: { id: true } });
  if (active) throw keyed.conflict(K.imeiAssignedToActive, { imei });
}

/** Digits only: "+90 536 970 08 89" and "905369700889" are the same phone number. */
const digitsOf = (n) => String(n ?? '').replace(/\D/g, '');

/** PhoneAssignmentDetail columns that hold a phone number, with the label used in error messages. */
const NUMBER_SLOTS = [
  ['sim1Number', 'SIM 1'],
  ['sim2Number', 'SIM 2'],
  ['wa1PhoneNumber', 'WhatsApp 1'],
  ['wa2PhoneNumber', 'WhatsApp 2'],
];

/** Assert that none of the given phone numbers (SIM or WhatsApp — the SIM number is the single source,
 * so they share one namespace) is already used by another ACTIVE assignment (QA F-02). Two places hold
 * a number and both are checked: a WHATSAPP account bound to a live assignment, and the SIM / WhatsApp
 * columns of every ACTIVE phone assignment. Numbers are compared digits-only. Throws 409 naming the
 * assignment code. Concurrent requests for the same number are serialised with a transaction-scoped
 * advisory lock, so the loser sees the winner's committed row instead of both passing the check.
 * @param {Array<string|null|undefined>} numbers
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string} [excludeAssignmentId] ignore this assignment (e.g. while activating it)
 */
async function assertNumbersFree(numbers, tx = prisma, excludeAssignmentId) {
  const wanted = [...new Set(numbers.map(digitsOf).filter(Boolean))];
  if (!wanted.length) return;
  await lockKeys(tx, 'handover-phone-number', wanted);
  const live = { status: 'ACTIVE', ...(excludeAssignmentId ? { id: { not: excludeAssignmentId } } : {}) };

  const accounts = await tx.account.findMany({
    where: { kind: 'WHATSAPP', currentAssignment: live },
    select: { identifier: true, currentAssignment: { select: { assignmentCode: true } } },
  });
  for (const a of accounts) {
    if (!wanted.includes(digitsOf(a.identifier))) continue;
    const assignmentCode = a.currentAssignment.assignmentCode;
    throw conflict(
      errorText(K.whatsappAccountInUse, { identifier: a.identifier, assignmentCode }),
      { number: a.identifier, assignmentCode },
      { key: K.whatsappAccountInUse, params: { identifier: a.identifier, assignmentCode } },
    );
  }

  const details = await tx.phoneAssignmentDetail.findMany({
    where: { assignment: live },
    select: { sim1Number: true, sim2Number: true, wa1PhoneNumber: true, wa2PhoneNumber: true, assignment: { select: { assignmentCode: true } } },
  });
  for (const d of details) {
    for (const [field, label] of NUMBER_SLOTS) {
      if (!d[field] || !wanted.includes(digitsOf(d[field]))) continue;
      const assignmentCode = d.assignment.assignmentCode;
      throw conflict(
        errorText(K.phoneNumberInUse, { number: d[field], slot: label, assignmentCode }),
        { number: d[field], slot: label, assignmentCode },
        { key: K.phoneNumberInUse, params: { number: d[field], slot: label, assignmentCode } },
      );
    }
  }
}

/**
 * The WHATSAPP account of one number, matched the way a human writes it: exactly as sent, digits-only, or with the
 * spacing / the leading `+` an operator typed. `null` when the inventory has no account for that number yet.
 *
 * The digits-only pass is deliberate: the account's identifier is normally already the digits-only number, but rows
 * created by hand, by an import or by an older seed may carry "+90 536 970 08 89". Accounts are few, so one extra
 * read is cheaper than creating a second row for a number the inventory already knows.
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string} number the WhatsApp / SIM number as the handover submitted it
 * @returns {Promise<{ id: string, identifier: string }|null>}
 */
async function findWhatsAppAccount(tx, number) {
  const digits = digitsOf(number);
  const exact = await tx.account.findFirst({
    where: { kind: 'WHATSAPP', identifier: { in: [...new Set([number, digits].filter(Boolean))] } },
    select: { id: true, identifier: true },
  });
  if (exact || !digits) return exact;
  const all = await tx.account.findMany({ where: { kind: 'WHATSAPP' }, select: { id: true, identifier: true } });
  return all.find((a) => digitsOf(a.identifier) === digits) ?? null;
}

/**
 * Phase 27 follow-up — every WhatsApp slot of a phone handover owns its ACCOUNT, and the handover binds it.
 *
 * A WhatsApp account IS the number (kind WHATSAPP, identifier = the digits-only number); the accounts screen can
 * create one by hand, but the number is born on the handover, so a handover carrying a number no account knows
 * creates the row here — inside the same transaction, so there is no half-created account and no handover without
 * its number. A number that already has an account is only bound, never duplicated; a number another LIVE assignment
 * holds never reaches this function (assertNumbersFree() answers the 409 first), so nothing is ever stolen.
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {{ id: string, assignmentCode: string }} assignment the handover the accounts are bound to
 * @param {Array<{ number: string }>} slots the WhatsApp slots that carry a number (wa1 / wa2)
 * @returns {Promise<Array<{ id: string, identifier: string, created: boolean }>>} the accounts that were bound
 */
async function bindWhatsAppAccounts(tx, assignment, slots) {
  const bound = [];
  for (const slot of slots) {
    const existing = await findWhatsAppAccount(tx, slot.number);
    const account =
      existing ??
      (await tx.account.create({
        data: {
          kind: 'WHATSAPP',
          identifier: digitsOf(slot.number), // the number, digits only — the form every lookup and report uses
          passwordEnc: encrypt(''), // a WhatsApp account signs in by SMS: no password, the 2-step PIN is optional
          isActive: true,
          isWhatsAppBackup: false,
          email: null,
          notes: `created automatically from phone handover ${assignment.assignmentCode}`,
        },
        select: { id: true, identifier: true },
      }));
    await tx.account.update({ where: { id: account.id }, data: { currentAssignmentId: assignment.id } });
    bound.push({ id: account.id, identifier: account.identifier, created: !existing });
  }
  return bound;
}

/** AssetCondition values (mirrors the Prisma enum). */
const CONDITIONS = ['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED'];

/** The condition every asset of a handover is handed over in (Phase 8 R4 rule 1): the value submitted for that
 * asset, else the asset's CURRENT condition — never a hard-coded default. The assets are read inside the handover
 * transaction, after assertAssetsFree() took the per-asset locks, so a concurrent handover / return cannot change
 * them between this read and the write-back.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {Map<string, string|null|undefined>} submitted assetId → submitted condition (absent / null = not given)
 * @returns {Promise<Map<string, { id: string, current: string, effective: string }>>} keyed by assetId, in `submitted` order
 */
async function resolveHandoverConditions(tx, submitted) {
  const rows = await tx.asset.findMany({ where: { id: { in: [...submitted.keys()] } }, select: { id: true, condition: true } });
  const currentById = new Map(rows.map((r) => [r.id, r.condition]));
  const resolved = new Map();
  for (const [id, wanted] of submitted) {
    // The route schemas already reject these (400); the service refuses them too so it never trusts its caller.
    if (wanted != null && !CONDITIONS.includes(wanted)) throw badRequest(`Invalid handover condition "${wanted}" (one of: ${CONDITIONS.join(', ')})`);
    const current = currentById.get(id);
    resolved.set(id, { id, current, effective: wanted ?? current });
  }
  return resolved;
}

/** Write the handover conditions back to the assets (Phase 8 R4 rule 3). For every asset handed over in a condition
 * other than its current one: asset.condition ← the handover condition, plus an UPDATED timeline entry on that asset
 * `{ field:'condition', from, to, assignmentCode, reason:'handover' }`. An asset handed over in the condition it
 * already has is left alone (no write, no entry). Runs inside the handover transaction, so a handover that fails
 * leaves every asset's condition untouched.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {{ id: string, assignmentCode: string, employeeId: string, workIdentityId?: string|null }} assignment
 * @param {Map<string, { id: string, current: string, effective: string }>} conditions from resolveHandoverConditions()
 * @returns {Promise<Array<{ assetId: string, from: string, to: string }>>} the conditions that were changed
 */
async function writeBackHandoverConditions(tx, assignment, conditions, userId) {
  const changes = [];
  for (const { id, current, effective } of conditions.values()) {
    if (effective === current) continue;
    await tx.asset.update({ where: { id }, data: { condition: effective } });
    await tx.assignmentTimelineEntry.create({
      data: {
        assignmentId: assignment.id,
        assetId: id,
        employeeId: assignment.employeeId,
        workIdentityId: assignment.workIdentityId ?? null,
        eventType: 'UPDATED',
        snapshot: { field: 'condition', from: current, to: effective, assignmentCode: assignment.assignmentCode, reason: 'handover' },
        createdById: userId,
      },
    });
    changes.push({ assetId: id, from: current, to: effective });
  }
  return changes;
}

/** Value of one custom field as it is shown on the handover form / assignment detail: null when empty (null, ""),
 * booleans as true / false (also when stored as the strings "true" / "false"), everything else as stored. */
function customFieldDisplayValue(type, raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') return null;
    if (type === 'boolean' && (text === 'true' || text === 'false')) return text === 'true';
    return text;
  }
  return raw; // numbers and real booleans — 0 and false are values, not "empty"
}

/** Custom-field values of several assets, loaded with ONE query (no N+1) and shaped for display (Phase 8 R3):
 * Map(assetId → [{ key, label, type, value }]) — only non-empty values, labelled from the category field
 * definition, ordered by the definition's sortOrder (then label, the order of the asset detail). Only fields that
 * apply to the asset's category count: its own or its parent's (a subcategory inherits the parent's columns).
 * @param {Array<{ id: string, categoryId: string, category?: { parentId?: string|null }|null }>} assets
 * @param {import('@prisma/client').Prisma.TransactionClient|typeof prisma} [db]
 */
async function customFieldsByAsset(assets, db = prisma) {
  const byId = new Map(assets.filter(Boolean).map((a) => [a.id, a]));
  const result = new Map([...byId.keys()].map((id) => [id, []]));
  if (!byId.size) return result;
  const rows = await db.assetCustomFieldValue.findMany({
    where: { assetId: { in: [...byId.keys()] } },
    select: { assetId: true, value: true, field: { select: { key: true, label: true, type: true, sortOrder: true, categoryId: true } } },
  });
  rows.sort((a, b) => a.field.sortOrder - b.field.sortOrder || a.field.label.localeCompare(b.field.label));
  for (const { assetId, value, field } of rows) {
    const asset = byId.get(assetId);
    if (field.categoryId !== asset.categoryId && field.categoryId !== asset.category?.parentId) continue;
    const shown = customFieldDisplayValue(field.type, value);
    if (shown !== null) result.get(assetId).push({ key: field.key, label: field.label, type: field.type, value: shown });
  }
  return result;
}

/** Prisma `where` for "this assignment sits in a room matching `roomWhere`" — the assignment's room is the
 * work-identity (seat) room, else the employee's room (contract §11). Used by the list, the detail guard and
 * the photo guard so all three give the same answer.
 * @param {import('@prisma/client').Prisma.RoomWhereInput} roomWhere e.g. { id } or { teamType: 'CALLCENTER' }
 */
function assignmentRoomWhere(roomWhere) {
  return {
    OR: [
      { workIdentity: { room: roomWhere } },
      { OR: [{ workIdentity: { is: null } }, { workIdentity: { roomId: null } }], employee: { room: roomWhere } },
    ],
  };
}

/** Room scope (rbac.roomScope) → assignment `where`. null scope = unrestricted. */
function assignmentScopeWhere(scope) {
  if (!scope) return {};
  return assignmentRoomWhere(scope.allCallCenter ? { teamType: 'CALLCENTER' } : { id: scope.roomId });
}

/** Resolve a WorkIdentity on-the-fly from { name, departmentTeamId, roomId },
 * creating it or re-activating an existing seat (CHANGE 4, contract §5.10).
 *
 * - Call-center identities (roomId set) use the @unique([name, roomId]) upsert.
 * - Non-call-center identities (roomId null) must NOT use upsert on the compound
 *   key: Postgres treats NULL as distinct in a unique index, so a NULL-room
 *   "name_roomId" upsert can never match. We match explicitly on
 *   name + departmentTeamId via findFirst instead (unique constraint §5.1).
 *
 * Returns the resolved WorkIdentity row ({ id, ... }). Caller uses `.id`.
 */
async function resolveWorkIdentity({ name, departmentTeamId, roomId }, tx = prisma) {
  const n = String(name ?? '').trim();
  if (!n) throw keyed.badRequest(K.workIdentityNameRequired);
  if (roomId) {
    // Phase 10 C1: an unknown room would otherwise surface as a raw foreign-key 409 from the upsert.
    if (!(await tx.room.findUnique({ where: { id: roomId }, select: { id: true } }))) {
      throw keyed.badRequest(K.roomNotFound, undefined, [{ path: 'roomId', message: errorText(K.roomNotFound) }]);
    }
    // Call-center seat: unique index @unique([name, roomId]) matches exactly.
    return tx.workIdentity.upsert({
      where: { name_roomId: { name: n, roomId } },
      update: { departmentTeamId: departmentTeamId ?? null, isActive: true },
      create: { name: n, departmentTeamId: departmentTeamId ?? null, roomId, isActive: true },
    });
  }
  // Non-call-center: room is null. Match explicitly by name + department.
  const existing = await tx.workIdentity.findFirst({
    where: { name: n, departmentTeamId },
  });
  if (existing) return existing;
  return tx.workIdentity.create({ data: { name: n, departmentTeamId, roomId, isActive: true } });
}

/** Resolve phone account IDs from the request body.
 * @param {Object} body - The request body
 * @returns {Object} { accountIds: string[], waIds: Array<{type: 'wa1'|'wa2', number: string}> }
 * - accountIds: Valid account IDs (UUIDs) for Bitrix accounts
 * - waIds: WhatsApp number identifiers (not UUIDs, handled separately)
 */
function resolvePhoneAccountIds({ bitrixAccountId, wa1PhoneNumber, wa2PhoneNumber }) {
  const accountIds = [];
  const waIds = [];
  if (bitrixAccountId) accountIds.push(bitrixAccountId);
  if (wa1PhoneNumber) waIds.push({ type: 'wa1', number: wa1PhoneNumber });
  if (wa2PhoneNumber) waIds.push({ type: 'wa2', number: wa2PhoneNumber });
  return { accountIds, waIds };
}

/** BE-1 — Phone assignment creation + listing + detail.
 * Core phone wizard (contract §7.6): create + activate atomically in one transaction.
 * Handover condition (Phase 8 R4): `phoneCondition` is the condition the PHONE is handed over in, `condition` the one
 * of the SIM / charger items; whatever is not submitted defaults to that asset's CURRENT condition. Every asset
 * handed over in a different condition than it has is updated to it (+ an UPDATED timeline entry) in the same transaction.
 * @returns the fully hydrated ACTIVE assignment.
 */
async function createPhoneAssignment(body, userId) {
  const {
    employeeId, workIdentityId, workIdentity, phoneAssetId, imei,
    sim1Number, sim1AssetId,
    wa1Business, wa1PhoneNumber, wa1BackupEmail, wa1BackupAccountId, wa1BackupDate, wa1BackupUsedGB, wa1BackupTotalGB,
    wa1ChatNormalCount, wa1ChatArchivedCount, wa1AppVariant,
    sim2Number, sim2AssetId,
    wa2Business, wa2PhoneNumber, wa2BackupEmail, wa2BackupAccountId, wa2BackupDate, wa2BackupUsedGB, wa2BackupTotalGB,
    wa2ChatNormalCount, wa2ChatArchivedCount, wa2AppVariant,
    bitrixAccountId, chargerCableAssetId, chargerAdapterAssetId,
    expectedReturnAt, notes,
    phoneCondition, condition,
  } = body;

  const assetIds = phoneAssetIds({ phoneAssetId, sim1AssetId, sim2AssetId, chargerCableAssetId, chargerAdapterAssetId });
  const { accountIds, waIds } = resolvePhoneAccountIds({ bitrixAccountId, wa1PhoneNumber, wa2PhoneNumber });

  // The same asset in two slots would collide on the (assignment, asset) unique key and surface as a 409.
  if (new Set(assetIds).size !== assetIds.length) throw badRequest('The same asset cannot be used in more than one slot of a phone handover');

  // SIM-single-source invariant (SIM_WHATSAPP_CORRECTIONS_PLAN): the SIM number and the
  // WhatsApp number must be the same. Enforce server-side so a bad client can't corrupt the record.
  if (sim1Number && wa1PhoneNumber && String(sim1Number).trim() !== String(wa1PhoneNumber).trim()) {
    throw badRequest('sim1Number and wa1PhoneNumber must be equal (the SIM number is the single source)');
  }
  if (sim2Number && wa2PhoneNumber && String(sim2Number).trim() !== String(wa2PhoneNumber).trim()) {
    throw badRequest('sim2Number and wa2PhoneNumber must be equal (the SIM number is the single source)');
  }
  // Slot 1 and slot 2 are two different SIMs: one number cannot sit in both.
  const slot1Number = digitsOf(sim1Number || wa1PhoneNumber);
  const slot2Number = digitsOf(sim2Number || wa2PhoneNumber);
  if (slot1Number && slot1Number === slot2Number) throw badRequest('The SIM 1 / WhatsApp 1 number and the SIM 2 / WhatsApp 2 number must be different');
  // A Bitrix login and a WhatsApp backup Gmail are different accounts: one row cannot fill both roles.
  if (bitrixAccountId && [wa1BackupAccountId, wa2BackupAccountId].includes(bitrixAccountId)) {
    throw badRequest('The Bitrix account and a WhatsApp backup account must be different accounts');
  }
  const phoneNumbers = [sim1Number, sim2Number, wa1PhoneNumber, wa2PhoneNumber];

  return prisma.$transaction(async (tx) => {
    // Phase 10 C5: a Call Center employee needs a named seat (checked before anything is written).
    await assertSeatNameAvailable(body, tx);

    // workIdentityId (legacy) takes precedence; otherwise upsert the seat on-the-fly.
    const wid = workIdentityId ?? (workIdentity && (await resolveWorkIdentity(workIdentity, tx)).id);

    // Validate the phone asset is a Phones-category asset.
    const phoneAsset = await tx.asset.findUnique({
      where: { id: phoneAssetId },
      include: { category: { select: { name: true } }, phoneDetail: { select: { imei: true } } },
    });
    if (!phoneAsset) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'phoneAssetId' });
    if (phoneAsset.category.name !== 'Phones') throw badRequest('phoneAssetId must be a Phones-category asset');

    // A request IMEI is only a cross-check of the selected phone (the IMEI lives on the asset): it must match (QA F-08).
    const assetImei = phoneAsset.phoneDetail?.imei ?? null;
    if (imei && imei !== assetImei) {
      throw badRequest(assetImei ? `imei does not match the IMEI recorded for phone "${phoneAsset.code}"` : `imei was supplied but phone "${phoneAsset.code}" has no IMEI on record`);
    }

    // SIM / charger ids must exist and be of the right category (400, not a FK 409) — QA F-10.
    await assertPhonePartsValid({ sim1AssetId, sim2AssetId, chargerCableAssetId, chargerAdapterAssetId }, tx);

    // Dual-use guards: assets (status/holder/active item), IMEI, accounts, backup e-mails, phone numbers.
    await assertAssetsFree(assetIds, tx);
    await assertImeiFree(imei ?? assetImei, tx);
    await assertAccountsFree(accountIds, tx);
    // Phase 27 BE-27: a linked backup account must be free and carry the right flags, and the address it mirrors is
    // the one the double-booking guard below sees (a text-only handover keeps the old behaviour).
    const backup = await resolveBackupAccounts(body, tx);
    await assertBackupEmailFree(
      {
        wa1BackupEmail: backup.emails.wa1BackupEmail ?? wa1BackupEmail,
        wa2BackupEmail: backup.emails.wa2BackupEmail ?? wa2BackupEmail,
      },
      tx,
    );
    await assertNumbersFree(phoneNumbers, tx);

    // Handover condition of the phone and of every part (R4): the submitted value, else the asset's current one.
    const submittedConditions = new Map([[phoneAssetId, phoneCondition]]);
    for (const id of [sim1AssetId, sim2AssetId, chargerCableAssetId, chargerAdapterAssetId]) if (id) submittedConditions.set(id, condition);
    const handover = await resolveHandoverConditions(tx, submittedConditions);
    const conditionOf = (id) => handover.get(id).effective;

    const code = await nextAssignmentCode(tx);
    const now = new Date();
    const expReturn = expectedReturnAt ? new Date(expectedReturnAt) : new Date(now.getTime() + DEFAULT_RETURN_MONTHS * 30 * 24 * 3600 * 1000);

    const assignment = await tx.assignment.create({
      data: {
        assignmentCode: code,
        type: 'PHONE',
        employeeId,
        workIdentityId: wid ?? null,
        assetId: phoneAssetId,
        status: 'ACTIVE',
        assignedAt: now,
        expectedReturnAt: expReturn,
        notes: notes ?? null,
        createdById: userId,
      },
    });

    // Assignment items: PRIMARY + SIM1 + SIM2 + CHARGER_CABLE + CHARGER_ADAPTER (only for present assets).
    const items = [
      { assetId: phoneAssetId, role: 'PRIMARY', conditionAtHandover: conditionOf(phoneAssetId) },
      ...(sim1AssetId ? [{ assetId: sim1AssetId, role: 'SIM1', conditionAtHandover: conditionOf(sim1AssetId) }] : []),
      ...(sim2AssetId ? [{ assetId: sim2AssetId, role: 'SIM2', conditionAtHandover: conditionOf(sim2AssetId) }] : []),
      ...(chargerCableAssetId ? [{ assetId: chargerCableAssetId, role: 'CHARGER_CABLE', conditionAtHandover: conditionOf(chargerCableAssetId) }] : []),
      ...(chargerAdapterAssetId ? [{ assetId: chargerAdapterAssetId, role: 'CHARGER_ADAPTER', conditionAtHandover: conditionOf(chargerAdapterAssetId) }] : []),
    ];
    await tx.assignmentItem.createMany({
      data: items.map((i) => ({ ...i, assignmentId: assignment.id, isActive: true })),
    });

    // Phone assignment detail (full §3.2 field set).
    const phoneDetail = await tx.phoneAssignmentDetail.create({
      data: {
        assignmentId: assignment.id,
        sim1Number: sim1Number ?? null,
        sim1AssetId: sim1AssetId ?? null,
        wa1Business: wa1Business ?? false,
        wa1PhoneNumber: wa1PhoneNumber ?? null,
        wa1BackupEmail: backup.emails.wa1BackupEmail ?? wa1BackupEmail ?? null,
        wa1BackupAccountId: wa1BackupAccountId ?? null,
        wa1BackupDate: wa1BackupDate ? new Date(wa1BackupDate) : null,
        wa1BackupUsedGB: wa1BackupUsedGB ?? null,
        wa1BackupTotalGB: wa1BackupTotalGB ?? null,
        wa1ChatNormalCount: wa1ChatNormalCount ?? null,
        wa1ChatArchivedCount: wa1ChatArchivedCount ?? null,
        wa1AppVariant: wa1AppVariant ?? null,
        sim2Number: sim2Number ?? null,
        sim2AssetId: sim2AssetId ?? null,
        wa2Business: wa2Business ?? false,
        wa2PhoneNumber: wa2PhoneNumber ?? null,
        wa2BackupEmail: backup.emails.wa2BackupEmail ?? wa2BackupEmail ?? null,
        wa2BackupAccountId: wa2BackupAccountId ?? null,
        wa2BackupDate: wa2BackupDate ? new Date(wa2BackupDate) : null,
        wa2BackupUsedGB: wa2BackupUsedGB ?? null,
        wa2BackupTotalGB: wa2BackupTotalGB ?? null,
        wa2ChatNormalCount: wa2ChatNormalCount ?? null,
        wa2ChatArchivedCount: wa2ChatArchivedCount ?? null,
        wa2AppVariant: wa2AppVariant ?? null,
        bitrixAccountId: bitrixAccountId ?? null,
        chargerCableAssetId: chargerCableAssetId ?? null,
        chargerAdapterAssetId: chargerAdapterAssetId ?? null,
        notes: notes ?? null,
      },
    });

    // Flip assets to ASSIGNED + holder + room.
    const widRoom = { roomId: await roomForAssignment(tx, employeeId, wid) };
    await flipAssetsToAssigned(tx, assetIds, employeeId, widRoom.roomId);

    // Bind accounts: actual account IDs (Bitrix) by ID, WhatsApp by identifier.
    if (accountIds.length) {
      await tx.account.updateMany({ where: { id: { in: accountIds } }, data: { currentAssignmentId: assignment.id } });
    }
    // Phase 27 BE-27 — bind the linked backup Gmails. resolveBackupAccounts() already saw them free under an advisory
    // lock; this compare-and-swap is the backstop that makes a lost race a 409 instead of two assignments holding it.
    if (backup.linked.length) {
      const bound = await tx.account.updateMany({
        where: { id: { in: backup.linked.map((slot) => slot.id) }, currentAssignmentId: null },
        data: { currentAssignmentId: assignment.id },
      });
      if (bound.count !== backup.linked.length) {
        throw conflict('A WhatsApp backup account was taken by another handover while this request was being processed; reload and try again');
      }
    }
    // WhatsApp accounts are bound by identifier (the number). assertNumbersFree() above already proved no other live
    // assignment uses these numbers, so this only (re)binds a free — or stale — account, and creates the account of a
    // number the inventory does not know yet (Phase 27 follow-up: the handover is where a WhatsApp number is born).
    await bindWhatsAppAccounts(tx, assignment, waIds);

    // Handover snapshot timeline entry (primary asset).
    const snapshot = buildSnapshot(assignment, phoneDetail, items);
    await writeAssignedEntry(tx, assignment, phoneAssetId, snapshot, userId);

    // Per-item timeline entries (BE-19): every non-primary item gets its own entry.
    for (const item of items) {
      if (item.assetId === phoneAssetId) continue;
      await writeAssignedEntry(tx, assignment, item.assetId, snapshot, userId);
    }

    // Write the handover conditions back to the assets that were handed over in a different condition (R4).
    await writeBackHandoverConditions(tx, assignment, handover, userId);

    return { assignment, phoneDetail, items, snapshot };
  });
}

/** Build the handover snapshot for the timeline entry.
 * @param {Object} assignment - The assignment object
 * @param {Object} phoneDetail - The phone detail object (or null)
 * @param {Array} items - The assignment items
 * @returns {Object} The snapshot object
 */
function buildSnapshot(assignment, phoneDetail, items) {
  return {
    assignmentCode: assignment.assignmentCode,
    type: assignment.type,
    status: assignment.status,
    assignedAt: assignment.assignedAt,
    expectedReturnAt: assignment.expectedReturnAt,
    employeeId: assignment.employeeId,
    workIdentityId: assignment.workIdentityId,
    assetId: assignment.assetId,
    notes: assignment.notes ?? null,
    phoneDetail: phoneDetail ?? null,
    items: items?.map((i) => ({
      assetId: i.assetId,
      role: i.role,
      conditionAtHandover: i.conditionAtHandover,
      isActive: i.isActive ?? true,
    })) ?? [],
  };
}

/** Append an ASSIGNED timeline entry for one asset of an assignment.
 * Uses Prisma's unchecked (scalar-FK) input throughout: it rejects a mix of `connect`
 * relations and scalar FKs such as `createdById` ("Unknown argument `createdById`"), and
 * `employeeId` is required on every entry. Same style as return.service.js.
 */
function writeAssignedEntry(tx, assignment, assetId, snapshot, userId) {
  return tx.assignmentTimelineEntry.create({
    data: {
      assignmentId: assignment.id,
      assetId,
      employeeId: assignment.employeeId,
      workIdentityId: assignment.workIdentityId ?? null,
      eventType: 'ASSIGNED',
      snapshot,
      createdById: userId,
    },
  });
}

/** Get the asset IDs that are part of the phone assignment.
 * @param {Object} opts - The options
 * @returns {string[]} Array of asset IDs
 */
function phoneAssetIds({ phoneAssetId, sim1AssetId, sim2AssetId, chargerCableAssetId, chargerAdapterAssetId }) {
  const ids = [phoneAssetId];
  if (sim1AssetId) ids.push(sim1AssetId);
  if (sim2AssetId) ids.push(sim2AssetId);
  if (chargerCableAssetId) ids.push(chargerCableAssetId);
  if (chargerAdapterAssetId) ids.push(chargerAdapterAssetId);
  return ids;
}

/** Create a draft assignment (contract §7.3) and reserve its PRIMARY asset.
 *
 * Prisma is used in its UNCHECKED (scalar-FK) input shape throughout: every relation is named by its
 * `*Id` scalar (`employeeId`, `workIdentityId`, `assetId`, `createdById`, and `assignmentId` on the
 * reserved item). Passing a relation (`employee: { connect: … }`), a nested write, or an unknown key
 * makes Prisma switch to the checked input shape, where `employee`, `asset` and `createdBy` are all
 * required — the "Argument employee is missing" 500 this fixes (the old code passed the non-existent
 * `phoneAssetId` key, which pushed the whole create into the checked shape).
 *
 * The draft reserves the asset through an ACTIVE AssignmentItem (§8): while the draft exists the asset
 * cannot be handed to anyone else — assertAssetsFree() sees this assignment's item and every other
 * caller is refused with the usual 409. The item is recorded in the asset's CURRENT condition (Phase 8
 * R4: never a hard-coded default), which is the condition it will be handed over in on activation.
 *
 * Photos are not written here: a client uploads them afterwards through `POST /assignments/:id/photos`,
 * which stores each Photo with its own `assignmentId` scalar — no nested photo write in this create.
 *
 * @param {{ type: string, employeeId: string, workIdentityId?: string|null, assetId: string, expectedReturnAt?: string|null, notes?: string|null }} body
 * @returns {Promise<Object>} the DRAFT assignment row
 */
async function createDraft(body, userId) {
  const { type, employeeId, workIdentityId, assetId, expectedReturnAt, notes } = body;
  return prisma.$transaction(async (tx) => {
    // The PRIMARY asset must exist (400 naming the field, never a raw FK 409) and be free right now.
    const asset = await tx.asset.findUnique({ where: { id: assetId }, select: { id: true, condition: true } });
    if (!asset) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'assetId' });
    await assertAssetsFree([assetId], tx);

    const code = await nextAssignmentCode(tx);
    const assignment = await tx.assignment.create({
      data: {
        assignmentCode: code,
        type,
        employeeId,
        workIdentityId: workIdentityId ?? null,
        assetId,
        status: 'DRAFT',
        // A DRAFT has no assignedAt yet (it is set on activation); only the optional due date is kept.
        expectedReturnAt: expectedReturnAt ? new Date(expectedReturnAt) : null,
        notes: notes ?? null,
        createdById: userId,
      },
    });

    // Reserve the primary asset (§8). Written as its own create with the `assignmentId` scalar so the
    // assignment create above stays in the unchecked shape (a nested `items: { create: … }` would force
    // the checked shape and demand `employee` / `asset` / `createdBy` connects).
    await tx.assignmentItem.create({
      data: { assignmentId: assignment.id, assetId, role: 'PRIMARY', conditionAtHandover: asset.condition, isActive: true },
    });
    return assignment;
  });
}

/** Activate a DRAFT assignment (contract §7.4): DRAFT → ACTIVE in one transaction.
 *
 * Called as `activate(tx, assignmentId, opts)` — the route hands in its client. When that client is the
 * root PrismaClient (`activate(prisma, …)`, what the route does) the whole activation is wrapped in one
 * interactive transaction; inside a transaction the given `tx` is used as-is.
 *
 * Steps, all-or-nothing:
 *  - re-read the row inside the transaction and claim the DRAFT state (a concurrent activation loses here
 *    with the same 409 the route's fast path sends);
 *  - require a PRIMARY item (and, for PHONE, the phoneDetail — a phone draft cannot be completed through
 *    this route, the phone wizard submits atomically);
 *  - re-check that every involved asset is still free, EXCLUDING this assignment's own DRAFT reservation;
 *  - flip the assets to ASSIGNED + holder + the seat's room (compare-and-swap, so a lost race is a 409);
 *  - bind the accounts and append one ASSIGNED handover snapshot per item (BE-19).
 *
 * @param {import('@prisma/client').PrismaClient|import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string} assignmentId
 * @param {{ employeeId?: string, workIdentityId?: string|null, accountIds?: string[], phoneDetail?: Object|null, notes?: string|null, userId?: string }} [opts]
 * @returns {Promise<{ assignment: Object, items: Array, snapshot: Object }>}
 */
async function activate(tx, assignmentId, opts = {}) {
  // The route passes the root client: run the whole activation in one transaction so a failure halfway
  // leaves the draft exactly as it was.
  if (tx === prisma) return prisma.$transaction((inner) => activate(inner, assignmentId, opts));

  const { employeeId, workIdentityId, accountIds = [], phoneDetail = null, notes, userId } = opts;
  const assignment = await tx.assignment.findUnique({
    where: { id: assignmentId },
    include: {
      items: { select: { id: true, assetId: true, role: true, conditionAtHandover: true, isActive: true } },
      phoneDetail: { select: { id: true, wa1PhoneNumber: true, wa2PhoneNumber: true } },
    },
  });
  if (!assignment) throw keyed.notFound(K.assignmentNotFound);
  if (assignment.status !== 'DRAFT') throw keyed.conflict(K.assignmentNotDraft, { status: assignment.status });

  const items = assignment.items ?? [];
  if (!items.some((item) => item.role === 'PRIMARY')) {
    throw badRequest('Assignment has no PRIMARY item — a draft must reserve its primary asset before it can be activated');
  }
  if (assignment.type === 'PHONE' && !assignment.phoneDetail) {
    throw badRequest('A PHONE assignment needs its phoneDetail before it can be activated — submit it through POST /assignments/phone');
  }

  // Fresh asset ids, primary first: the row's own asset plus every reserved item (the route's copy of the
  // list is a pre-transaction read and is deliberately not trusted here).
  const assetIds = [...new Set([assignment.assetId, ...items.map((item) => item.assetId)])];
  await assertAssetsFree(assetIds, tx, assignment.id);
  await assertAccountsFree(accountIds, tx);

  const now = new Date();
  const expectedReturnAt = assignment.expectedReturnAt ?? new Date(now.getTime() + DEFAULT_RETURN_MONTHS * 30 * 24 * 3600 * 1000);
  // Claim the DRAFT → ACTIVE transition atomically (the return flow's F-01 pattern): of two concurrent
  // activations exactly one matches the DRAFT row, the loser writes nothing and gets the 409.
  const claimed = await tx.assignment.updateMany({
    where: { id: assignment.id, status: 'DRAFT' },
    data: {
      status: 'ACTIVE',
      assignedAt: now,
      expectedReturnAt,
      ...(employeeId ? { employeeId } : {}),
      ...(workIdentityId !== undefined ? { workIdentityId: workIdentityId ?? null } : {}),
      ...(notes !== undefined ? { notes: notes ?? null } : {}),
    },
  });
  if (claimed.count === 0) {
    const current = await tx.assignment.findUnique({ where: { id: assignment.id }, select: { status: true } });
    throw keyed.conflict(K.assignmentNotDraft, { status: current?.status ?? 'unknown' });
  }
  const updated = await tx.assignment.findUnique({ where: { id: assignment.id } });

  // Hand the assets over: ASSIGNED + holder + the seat's room (compare-and-swap on the free state).
  const seat = { roomId: await roomForAssignment(tx, updated.employeeId, updated.workIdentityId) };
  await flipAssetsToAssigned(tx, assetIds, updated.employeeId, seat.roomId);

  // Bind the accounts the draft carried (phone drafts keep theirs on the phoneDetail).
  if (accountIds.length) {
    await tx.account.updateMany({ where: { id: { in: accountIds } }, data: { currentAssignmentId: assignment.id } });
  }
  // A phone draft that carries WhatsApp numbers gets exactly what the wizard gives them (Phase 27 follow-up): the
  // number's ACCOUNT exists and is bound to the handover, created on the spot when the inventory does not know it.
  // A number another LIVE assignment holds is the same 409 the wizard answers — no stealing, no duplicate row.
  const waNumbers = [assignment.phoneDetail?.wa1PhoneNumber, assignment.phoneDetail?.wa2PhoneNumber].filter(Boolean);
  if (waNumbers.length) {
    await assertNumbersFree(waNumbers, tx, assignment.id);
    await bindWhatsAppAccounts(tx, updated, waNumbers.map((number) => ({ number })));
  }

  // Handover snapshot timeline entry per item (BE-19): primary first, then every other reserved item.
  const snapshot = buildSnapshot(updated, phoneDetail ?? null, items);
  const actorId = userId ?? updated.createdById;
  for (const item of items) {
    await writeAssignedEntry(tx, updated, item.assetId, snapshot, actorId);
  }

  return { assignment: updated, items, snapshot };
}

/** CREATE + ACTIVATE a NON-phone assignment atomically in one transaction.
 * Accepts LAPTOP / PRINTER / SIM / GENERAL asset types. PHONE is rejected by the
 * route-level schema (phones must go through /assignments/phone).
 * Flipping the PRIMARY asset to ASSIGNED, setting holder + room from the resolved
 * work identity, writing an ASSIGNED timeline snapshot (phoneDetail:null),
 * and honouring expectedReturnAt.
 * Handover condition (Phase 8 R4): `conditionAtHandover` is the condition of the PRIMARY asset, `accessoryConditions`
 * the one of each accessory; whatever is not submitted defaults to that asset's CURRENT condition. Every asset
 * handed over in a different condition than it has is updated to it (+ an UPDATED timeline entry) in the same transaction.
 * @returns {Promise<{assignment, items, snapshot}>}
 */
async function createGenericAssignment(body, userId) {
  const {
    type, employeeId, workIdentityId, workIdentity, assetId,
    conditionAtHandover, expectedReturnAt, notes,
  } = body;
  // The route schema is .nullish(): a client may send null, which must behave like "not provided".
  const accessoryAssetIds = body.accessoryAssetIds ?? [];
  const accessoryConditions = body.accessoryConditions ?? [];

  // Accessory input sanity (400s before the DB is touched). A repeated id would otherwise hit the
  // (assignment, asset) unique key and come back as a confusing 409.
  if (new Set(accessoryAssetIds).size !== accessoryAssetIds.length) throw badRequest('accessoryAssetIds lists the same asset more than once');
  if (accessoryAssetIds.includes(assetId)) throw badRequest('assetId cannot also be listed in accessoryAssetIds');
  // Per-accessory handover condition (QA F-22). An accessory without an entry is handed over in its current condition.
  const accessoryCondition = new Map();
  for (const { assetId: id, condition: c } of accessoryConditions) {
    if (!accessoryAssetIds.includes(id)) throw badRequest(`accessoryConditions refers to asset ${id}, which is not in accessoryAssetIds`);
    if (accessoryCondition.has(id)) throw badRequest(`accessoryConditions lists asset ${id} more than once`);
    accessoryCondition.set(id, c);
  }

  return prisma.$transaction(async (tx) => {
    // Phase 10 C5: a Call Center employee needs a named seat (checked before anything is written).
    await assertSeatNameAvailable(body, tx);

    // The PRIMARY asset must exist and must NOT be a Phones-category asset.
    const asset = await tx.asset.findUnique({
      where: { id: assetId },
      include: { category: { select: { name: true } } },
    });
    if (!asset) throw keyed.badRequest(K.fieldDoesNotExist, { field: 'assetId' });
    if (asset.category.name === 'Phones') throw badRequest('phone assets must be assigned via /assignments/phone');

    // Accessories must exist: say so with a 400 instead of letting the FK error surface as a 409 (QA F-22).
    if (accessoryAssetIds.length) {
      const found = await loadAssetsById(tx, accessoryAssetIds);
      const unknown = accessoryAssetIds.filter((id) => !found.has(id));
      if (unknown.length) throw badRequest(`accessoryAssetIds contains unknown asset id(s): ${unknown.join(', ')}`);
    }

    // All involved assets (PRIMARY + accessories) must be free: AVAILABLE, unheld and in no active assignment.
    const allAssetIds = [assetId, ...accessoryAssetIds];
    await assertAssetsFree(allAssetIds, tx);

    // Handover condition of the primary asset and of every accessory (R4): the submitted value, else the asset's current one.
    const submittedConditions = new Map([[assetId, conditionAtHandover]]);
    for (const id of accessoryAssetIds) submittedConditions.set(id, accessoryCondition.get(id));
    const handover = await resolveHandoverConditions(tx, submittedConditions);
    const conditionOf = (id) => handover.get(id).effective;

    // workIdentityId (legacy) takes precedence; otherwise upsert the seat on-the-fly.
    const wid = workIdentityId ?? (workIdentity && (await resolveWorkIdentity(workIdentity, tx)).id);

    const code = await nextAssignmentCode(tx);
    const now = new Date();
    const expReturn = expectedReturnAt ? new Date(expectedReturnAt) : new Date(now.getTime() + DEFAULT_RETURN_MONTHS * 30 * 24 * 3600 * 1000);

    const assignment = await tx.assignment.create({
      data: {
        assignmentCode: code,
        type, // validated by the route (genericType) — 'GENERIC' is not an AssignmentType value
        employeeId,
        workIdentityId: wid ?? null,
        assetId,
        status: 'ACTIVE',
        assignedAt: now,
        expectedReturnAt: expReturn,
        notes: notes ?? null,
        createdById: userId,
      },
    });

    // Assignment items: PRIMARY + BUNDLED (accessories, each with its own handover condition).
    const items = [
      { assignmentId: assignment.id, assetId, role: 'PRIMARY', conditionAtHandover: conditionOf(assetId), isActive: true },
      ...accessoryAssetIds.map((id) => ({ assignmentId: assignment.id, assetId: id, role: 'BUNDLED', conditionAtHandover: conditionOf(id), isActive: true })),
    ];
    await tx.assignmentItem.createMany({
      data: items,
    });

    // Flip ALL involved assets to ASSIGNED + holder + room (seat room, else the employee's room).
    const widRoom = { roomId: await roomForAssignment(tx, employeeId, wid) };
    await flipAssetsToAssigned(tx, allAssetIds, employeeId, widRoom.roomId);

    // ASSIGNED handover snapshot (no phone detail for generic types).
    const snapshot = buildSnapshot(assignment, null, items);
    await writeAssignedEntry(tx, assignment, assignment.assetId, snapshot, userId);

    // Per-item timeline entries (BE-19): every bundled (accessory) item gets its own entry.
    for (const item of items) {
      if (item.assetId === assetId) continue;
      await writeAssignedEntry(tx, assignment, item.assetId, snapshot, userId);
    }

    // Write the handover conditions back to the assets that were handed over in a different condition (R4).
    await writeBackHandoverConditions(tx, assignment, handover, userId);

    return { assignment, items, snapshot };
  });
}

module.exports = {
  DEFAULT_RETURN_MONTHS,
  CONDITIONS,
  nextAssignmentCode,
  assertAssetsFree,
  assertAccountsFree,
  assertBackupEmailFree,
  resolveBackupAccounts,
  assertSeatNameAvailable,
  assertImeiFree,
  assertNumbersFree,
  assertPhonePartsValid,
  resolveHandoverConditions,
  writeBackHandoverConditions,
  customFieldsByAsset,
  assignmentRoomWhere,
  assignmentScopeWhere,
  resolveWorkIdentity,
  buildSnapshot,
  phoneAssetIds,
  resolvePhoneAccountIds,
  createDraft,
  activate,
  createPhoneAssignment,
  createGenericAssignment,
};
