'use strict';
/**
 * Phase 11 Q1 — the scanner's one box. The QR never carries a URL: it holds a versioned, host-independent
 * token `HVS1:ASSET:<uuid>` / `HVS1:ASSIGN:<uuid>` built from the record's permanent id. This endpoint also
 * accepts what an operator can type or another sticker can carry: a full URL wrapping the token (future
 * proofing), a bare uuid, an asset code, an assignment code, an IMEI or a serial number.
 *
 * Resolution order is fixed and first-hit-wins, so one input can only ever answer with one entity:
 *   1. token; 2. URL (token anywhere, else a uuid in the last two path segments); 3. bare uuid;
 *   4. asset code → assignment code → phone IMEI → serial number.
 * A record outside the caller's room scope is a 404 with the same "nothing matches" text — never a hint
 * that it exists (the detail routes' rule).
 */
const express = require('express');
const { z } = require('zod');
const prisma = require('../db');
const { AppError, asyncHandler } = require('../utils/errors');
const { validate } = require('../middleware/validate');
const { requireCapability, roomScope } = require('../middleware/rbac');
const { assignmentScopeWhere } = require('../services/assignment.service');

const router = express.Router();
/** Everyone signed in may scan: `inventory:read` covers exactly the same four roles as `assignments:read`. */
const read = requireCapability('inventory:read');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SRC = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** `HVS1:ASSET:<uuid>` / `HVS1:ASSIGN:<uuid>` — prefix and uuid case-insensitive; the uuid is lower-cased. */
const TOKEN_RE = new RegExp(`^HVS1:(ASSET|ASSIGN):(${UUID_SRC})$`, 'i');
const TOKEN_ANYWHERE_RE = new RegExp(`HVS1:(ASSET|ASSIGN):(${UUID_SRC})`, 'i');

const resolveQuery = z.object({ q: z.string().trim().min(1).max(200) });

/** Asset shape the card needs; the room rule below is the asset detail's (assets.routes.js scopeWhere), kept
 *  local like photos.routes.js does so the two stay in step. */
const assetSelect = {
  id: true,
  code: true,
  name: true,
  serialNumber: true,
  condition: true,
  status: true,
  category: { select: { name: true } },
  room: { select: { code: true } },
  currentHolder: { select: { fullName: true } },
};

/** An assignment's room is its work identity's (seat) room, else the employee's room — one rule shared with the
 *  list / detail / photo guards through assignment.service. Items are read for `firstItems` (cap 5) + the count. */
const assignmentSelect = {
  id: true,
  assignmentCode: true,
  type: true,
  status: true,
  assignedAt: true,
  returnedAt: true,
  employee: { select: { fullName: true, departmentTeam: { select: { name: true } }, room: { select: { code: true } } } },
  items: { orderBy: [{ role: 'asc' }, { asset: { code: 'asc' } }], take: 5, select: { asset: { select: { code: true } } } },
  _count: { select: { items: true } },
};

/** Asset visibility for a scoped user — TEAM_LEADER: in their room or held by an employee of it;
 *  CALL_CENTER_MANAGER: any CALLCENTER room or held by an employee of one; ADMIN / MANAGER: everything. */
function assetScopeWhere(scope) {
  if (!scope) return {};
  return scope.allCallCenter
    ? { OR: [{ room: { teamType: 'CALLCENTER' } }, { currentHolder: { room: { teamType: 'CALLCENTER' } } }] }
    : { OR: [{ roomId: scope.roomId }, { currentHolder: { roomId: scope.roomId } }] };
}

const findAsset = (where, user) =>
  prisma.asset.findFirst({ where: { AND: [where, assetScopeWhere(roomScope(user))] }, select: assetSelect });
const findAssignment = (where, user) =>
  prisma.assignment.findFirst({ where: { AND: [where, assignmentScopeWhere(roomScope(user))] }, select: assignmentSelect });

function assetHit(asset) {
  return {
    type: 'ASSET',
    id: asset.id,
    code: asset.code,
    title: asset.name,
    subtitle: asset.serialNumber ? `${asset.code} · ${asset.serialNumber}` : asset.code,
    status: asset.status,
    href: `/assets/${asset.id}`,
    meta: {
      condition: asset.condition,
      category: asset.category?.name ?? null,
      room: asset.room?.code ?? null,
      holder: asset.currentHolder?.fullName ?? null,
    },
  };
}

function assignmentHit(assignment) {
  return {
    type: 'ASSIGNMENT',
    id: assignment.id,
    code: assignment.assignmentCode,
    title: assignment.assignmentCode,
    subtitle: `${assignment.employee.fullName} · ${assignment.type}`,
    status: assignment.status,
    href: `/assignments/${assignment.id}`,
    meta: {
      employee: assignment.employee.fullName,
      department: assignment.employee.departmentTeam?.name ?? null,
      room: assignment.employee.room?.code ?? null,
      assignedAt: assignment.assignedAt,
      returnedAt: assignment.returnedAt,
      itemCount: assignment._count.items,
      firstItems: assignment.items.map((i) => i.asset.code),
    },
  };
}

/** A token names exactly one kind of record: if that record is missing or out of scope, nothing else is tried. */
async function resolveToken(kind, id, user) {
  const lower = id.toLowerCase();
  if (kind.toUpperCase() === 'ASSET') {
    const asset = await findAsset({ id: lower }, user);
    return asset ? assetHit(asset) : null;
  }
  const assignment = await findAssignment({ id: lower }, user);
  return assignment ? assignmentHit(assignment) : null;
}

/** Bare uuid: an asset, else an assignment. */
async function resolveUuid(id, user) {
  const asset = await findAsset({ id: id.toLowerCase() }, user);
  if (asset) return assetHit(asset);
  const assignment = await findAssignment({ id: id.toLowerCase() }, user);
  return assignment ? assignmentHit(assignment) : null;
}

/** A http(s) URL → its decoded text (a percent-encoded token still matches) and its last two path segments. */
function urlParts(text) {
  if (!/^https?:\/\//i.test(text)) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const decode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  return {
    decoded: decode(url.href),
    tail: url.pathname.split('/').filter(Boolean).map(decode).slice(-2),
  };
}

async function resolve(q, user) {
  const token = q.match(TOKEN_RE);
  if (token) return resolveToken(token[1], token[2], user);

  if (/^https?:\/\//i.test(q)) {
    const url = urlParts(q);
    if (!url) return null;
    const wrapped = url.decoded.match(TOKEN_ANYWHERE_RE);
    if (wrapped) return resolveToken(wrapped[1], wrapped[2], user);
    const uuid = url.tail.find((s) => UUID_RE.test(s));
    return uuid ? resolveUuid(uuid, user) : null;
  }

  if (UUID_RE.test(q)) return resolveUuid(q, user);

  const asset = await findAsset({ code: { equals: q, mode: 'insensitive' } }, user);
  if (asset) return assetHit(asset);
  const assignment = await findAssignment({ assignmentCode: { equals: q, mode: 'insensitive' } }, user);
  if (assignment) return assignmentHit(assignment);
  const byImei = await findAsset({ phoneDetail: { imei: q } }, user);
  if (byImei) return assetHit(byImei);
  const bySerial = await findAsset({ serialNumber: { equals: q, mode: 'insensitive' } }, user);
  return bySerial ? assetHit(bySerial) : null;
}

const nothingMatches = (q) =>
  new AppError(
    404,
    'NOT_FOUND',
    `Nothing matches "${q}". Try the asset code (e.g. PHN-000005) or the assignment code (e.g. A-000001).`,
  );

// GET /api/v1/scan/resolve?q=<anything the reader can produce>
router.get(
  '/resolve',
  read,
  validate({ query: resolveQuery }),
  asyncHandler(async (req, res) => {
    const { q } = req.validQuery;
    const data = await resolve(q, req.user);
    if (!data) throw nothingMatches(q);
    res.json({ data });
  }),
);

module.exports = router;
