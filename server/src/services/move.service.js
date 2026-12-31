'use strict';
/**
 * Moving an assignment — "zimmet devri".
 *
 * One action that closes the current handover and opens a fresh one for another employee with exactly the
 * same equipment: phone, SIM 1/2, both WhatsApp identities (numbers, backup mails, backup state, chat
 * counts, app variant), Bitrix account, charger cable + adapter, and the bundled accessories.
 *
 * Design (agreed with the owner):
 *   1. the outgoing handover is closed by the SAME return service the Return button uses — return record,
 *      comparison, timeline, assets released, accounts freed, room back to IT. Nothing is bypassed;
 *   2. a new ACTIVE assignment is created for the target employee carrying the same assets and the same
 *      phone details. The chat counts and backup state captured in the return phase become the new
 *      handover's baseline, so the next return compares against them;
 *   3. handover photos are copied (new rows, same files on disk), so the new holder's record has them;
 *   4. both ids come back so the UI can print the two documents: the return receipt for the outgoing
 *      employee and the handover receipt for the incoming one.
 *
 * Ordering and failure handling: step 1 commits on its own (it is the existing transactional return). If
 * step 2 fails, the return stands and every asset is AVAILABLE and free — nothing is lost and nothing is
 * half-assigned; the operator can simply use the normal Assign flow. That is strictly safer than the
 * reverse (an assignment created against assets still held by someone else).
 */
const prisma = require('../db');
const { applyReturn } = require('./return.service');
const { createPhoneAssignment, createGenericAssignment } = require('./assignment.service');
const { keyed } = require('../utils/errors');
const { ERROR_KEYS: K } = require('../utils/errorKeys');

const conflict = keyed.conflict;
const badRequest = keyed.badRequest;

/** Map every involved asset to the condition it came back in (the return's own summary). */
function conditionMap(returned) {
  const m = new Map();
  for (const c of returned.assetConditions ?? []) m.set(c.assetId, c.to);
  return m;
}

/** The phone detail → a createPhoneAssignment body. Everything is copied as-is except the identity. */
function phoneBody(pd, base) {
  const body = {
    employeeId: base.employeeId,
    workIdentityId: base.workIdentityId ?? undefined,
    workIdentity: base.workIdentity ?? undefined,
    phoneAssetId: base.phoneAssetId,
    condition: base.condition ?? undefined,
    phoneCondition: base.condition ?? undefined,
    notes: base.notes,
    sim1Number: pd.sim1Number, sim1AssetId: pd.sim1AssetId,
    wa1Business: pd.wa1Business, wa1PhoneNumber: pd.wa1PhoneNumber, wa1BackupEmail: pd.wa1BackupEmail,
    wa1BackupAccountId: pd.wa1BackupAccountId ?? undefined,
    wa1BackupDate: pd.wa1BackupDate, wa1BackupUsedGB: num(pd.wa1BackupUsedGB), wa1BackupTotalGB: num(pd.wa1BackupTotalGB),
    wa1ChatNormalCount: pd.wa1ChatNormalCount, wa1ChatArchivedCount: pd.wa1ChatArchivedCount,
    wa1AppVariant: pd.wa1AppVariant ?? undefined,
    sim2Number: pd.sim2Number, sim2AssetId: pd.sim2AssetId,
    wa2Business: pd.wa2Business, wa2PhoneNumber: pd.wa2PhoneNumber, wa2BackupEmail: pd.wa2BackupEmail,
    wa2BackupAccountId: pd.wa2BackupAccountId ?? undefined,
    wa2BackupDate: pd.wa2BackupDate, wa2BackupUsedGB: num(pd.wa2BackupUsedGB), wa2BackupTotalGB: num(pd.wa2BackupTotalGB),
    wa2ChatNormalCount: pd.wa2ChatNormalCount, wa2ChatArchivedCount: pd.wa2ChatArchivedCount,
    wa2AppVariant: pd.wa2AppVariant ?? undefined,
    bitrixAccountId: pd.bitrixAccountId ?? undefined,
    chargerCableAssetId: pd.chargerCableAssetId ?? undefined,
    chargerAdapterAssetId: pd.chargerAdapterAssetId ?? undefined,
  };
  return stripUndefined(body);
}


/** Fields the return phase can change and that must become the NEW handover's starting values. */
const CARRIED = [
  'wa1ChatNormalCount', 'wa1ChatArchivedCount', 'wa1BackupDate', 'wa1BackupUsedGB', 'wa1BackupTotalGB',
  'wa2ChatNormalCount', 'wa2ChatArchivedCount', 'wa2BackupDate', 'wa2BackupUsedGB', 'wa2BackupTotalGB',
];

/**
 * The counts and backup state typed at the move are the new handover's baseline (owner decision).
 * `comparison` already carries the effective value at return for every comparable field (explicit entry
 * or the handover value when the key was omitted), so it is the one source for these numbers.
 */
function applyCarriedValues(body, comparison) {
  const byKey = new Map((comparison ?? []).map((c) => [c.fieldKey, c.valueAtReturn]));
  for (const key of CARRIED) {
    if (!byKey.has(key)) continue;
    const v = byKey.get(key);
    if (v === null || v === undefined || v === '') continue;
    body[key] = typeof v === 'string' && key.endsWith('Date') ? v : Number(v);
  }
  return body;
}

const num = (v) => (v === null || v === undefined ? undefined : Number(v));
const stripUndefined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Bundled accessories do not travel through createPhoneAssignment: attach them to the new record here. */
async function attachBundled(assignmentId, assetIds, employeeId, roomId, conditions) {
  if (!assetIds.length) return;
  await prisma.$transaction(async (tx) => {
    await tx.assignmentItem.createMany({
      data: assetIds.map((assetId) => ({
        assignmentId, assetId, role: 'BUNDLED',
        conditionAtHandover: conditions.get(assetId) ?? 'GOOD', isActive: true,
      })),
      skipDuplicates: true,
    });
    await tx.asset.updateMany({
      where: { id: { in: assetIds } },
      data: { status: 'ASSIGNED', currentHolderEmployeeId: employeeId, ...(roomId ? { roomId } : {}) },
    });
  });
}

/** Copy the handover photos of the old assignment onto the new one (same file, new row). */
async function copyPhotos(fromAssignmentId, toAssignmentId, userId) {
  const photos = await prisma.photo.findMany({
    where: { assignmentId: fromAssignmentId, context: 'HANDOVER' },
    select: { assetId: true, type: true, context: true, fileName: true, path: true, mimeType: true, sizeBytes: true },
  });
  if (!photos.length) return 0;
  await prisma.photo.createMany({
    data: photos.map((p) => ({ ...p, assignmentId: toAssignmentId, uploadedById: userId ?? null })),
  });
  return photos.length;
}

/**
 * @param assignment  full assignment (loadAssignment shape: items, phoneDetail, employee, asset)
 * @param payload     { targetEmployeeId, targetWorkIdentityId?, targetWorkIdentity?, returnCondition, returnNotes, returnState, itemConditions }
 * @param user        the acting user
 */
async function moveAssignment(assignment, payload, user) {
  const {
    targetEmployeeId, targetWorkIdentityId, targetWorkIdentity,
    returnCondition, returnNotes, returnState, itemConditions,
  } = payload;

  if (assignment.status !== 'ACTIVE') throw conflict(K.assignmentNotActive, { status: assignment.status });
  if (!targetEmployeeId) throw badRequest(K.employeeNotFound);
  if (targetEmployeeId === assignment.employeeId) {
    throw badRequest(K.moveSameEmployee);
  }
  const target = await prisma.employee.findUnique({
    where: { id: targetEmployeeId },
    select: { id: true, fullName: true, roomId: true },
  });
  if (!target) throw badRequest(K.employeeNotFound);

  const pd = assignment.phoneDetail ?? null;
  const bundled = (assignment.items ?? []).filter((i) => i.role === 'BUNDLED').map((i) => i.assetId);
  const oldCode = assignment.assignmentCode;
  const oldHolder = assignment.employee?.fullName ?? '';

  // ── 1. close the outgoing handover (the real return service) ───────────────────────────────
  const returned = await applyReturn(assignment, { returnCondition, returnNotes, returnState, itemConditions }, user);

  const stillOut = (returned.unreturnedItems ?? []).filter((u) => u.status === 'OPEN');
  if (stillOut.length) {
    throw conflict(K.moveItemsOutstanding, { count: stillOut.length });
  }

  const conditions = conditionMap(returned);
  const primaryCondition = conditions.get(assignment.assetId);
  const note = `Moved from ${oldCode}${oldHolder ? ` (${oldHolder})` : ''}`;

  // ── 2. the new handover ─────────────────────────────────────────────────────────────────────
  let createdId;
  let createdCode;
  if (pd) {
    const body = applyCarriedValues(phoneBody(pd, {
      employeeId: targetEmployeeId,
      workIdentityId: targetWorkIdentityId,
      workIdentity: targetWorkIdentity,
      phoneAssetId: assignment.assetId,
      condition: primaryCondition,
      notes: note,
    }), returned.comparison);
    const res = await createPhoneAssignment(body, user.id);
    createdId = res.assignment.id;
    createdCode = res.assignment.assignmentCode;

    // accessories: same assets, handed over in the condition they came back in
    const seatRoom = targetWorkIdentityId
      ? (await prisma.workIdentity.findUnique({ where: { id: targetWorkIdentityId }, select: { roomId: true } }))?.roomId
      : null;
    await attachBundled(createdId, bundled, targetEmployeeId, seatRoom ?? target.roomId, conditions);
  } else {
    const res = await createGenericAssignment({
      employeeId: targetEmployeeId,
      workIdentityId: targetWorkIdentityId ?? undefined,
      workIdentity: targetWorkIdentity ?? undefined,
      assetId: assignment.assetId,
      condition: primaryCondition,
      accessoryAssetIds: bundled,
      accessoryConditions: bundled.map((id) => ({ assetId: id, condition: conditions.get(id) ?? 'GOOD' })),
      notes: note,
    }, user.id);
    createdId = res.assignment.id;
    createdCode = res.assignment.assignmentCode;
  }

  // ── 3. photos travel with the phone ─────────────────────────────────────────────────────────
  const copiedPhotos = await copyPhotos(assignment.id, createdId, user.id);

  return {
    returned: {
      assignmentId: assignment.id,
      assignmentCode: oldCode,
      employeeName: oldHolder || null,
      returnRecordId: returned.record?.id ?? null,
    },
    created: {
      assignmentId: createdId,
      assignmentCode: createdCode,
      employeeId: targetEmployeeId,
      employeeName: target.fullName,
    },
    copiedPhotos,
    comparison: returned.comparison,
  };
}

module.exports = { moveAssignment };
