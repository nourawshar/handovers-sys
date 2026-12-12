'use strict';
const prisma = require('../db');
const { badRequest } = require('../utils/errors');

/** A code prefix as the generator accepts it (2–5 capital letters) — the prefix becomes part of an SQL identifier. */
const PREFIX_RE = /^[A-Z]{2,5}$/;
/** An asset code the generator could have produced: `<prefix>-<digits>` (PHN-000122). Case is tolerated. */
const CODE_RE = /^([A-Za-z]{2,5})-(\d{1,12})$/;
/** Assignment codes use the single letter A (contract §7.1) and their own sequence. */
const ASSIGNMENT_CODE_RE = /^A-(\d{1,12})$/;
const ASSIGNMENT_SEQ = 'assignment_code_seq';

/** Next human-friendly code for a prefix, e.g. PHN-000123 (per-prefix PostgreSQL sequence, created on demand). */
async function nextCode(prefix, tx = prisma) {
  if (!PREFIX_RE.test(prefix)) throw new Error(`Invalid code prefix: ${prefix}`);
  const seq = `asset_code_seq_${prefix.toLowerCase()}`; // safe: validated above
  await tx.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS "${seq}" START 1`);
  const [{ n }] = await tx.$queryRawUnsafe(`SELECT nextval('"${seq}"')::int AS n`);
  return `${prefix}-${String(n).padStart(6, '0')}`;
}

/** Raise a sequence to at least `min`. Never lowers it: a number already handed out must never be handed out again. */
async function raiseSequence(tx, seq, min) {
  await tx.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS "${seq}" START 1`);
  await tx.$queryRawUnsafe(`SELECT setval('"${seq}"', GREATEST($1::bigint, (SELECT last_value FROM "${seq}")))`, min);
}

/** Make sure a sequence is at least `min` (used by the seed when explicit codes are inserted). */
async function bumpSequence(prefix, min, tx = prisma) {
  if (!PREFIX_RE.test(prefix)) throw new Error(`Invalid code prefix: ${prefix}`);
  return raiseSequence(tx, `asset_code_seq_${prefix.toLowerCase()}`, min);
}

/** Highest numeric suffix per prefix among `codes`. Anything the generator could not produce is ignored. */
function highestPerPrefix(codes) {
  const highest = new Map();
  for (const raw of codes) {
    const m = CODE_RE.exec(String(raw ?? '').trim());
    if (!m) continue;
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n)) continue;
    const prefix = m[1].toUpperCase();
    if (n > (highest.get(prefix) ?? 0)) highest.set(prefix, n);
  }
  return highest;
}

/** Highest assignment number among `codes` (A-000134 → 134); 0 when there is none. */
function highestAssignmentNumber(codes) {
  let highest = 0;
  for (const raw of codes) {
    const m = ASSIGNMENT_CODE_RE.exec(String(raw ?? '').trim());
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > highest) highest = n;
  }
  return highest;
}

/**
 * Phase 23 BE-23A — move the per-prefix counters up to the codes the DATABASE already holds.
 *
 * A restore keeps the codes (PHN-000122, A-000134) but the counters are not part of a backup, and an Excel import
 * can install codes nobody generated (ADP-000090). Either way the next created record must continue after the
 * highest code in use, or it collides with a code that is already printed on a label. The numbers are read from
 * the database (never from the file), a counter is only ever raised, and an empty table is a no-op — so this is
 * safe to run twice and safe to run on a fresh database.
 *
 * @param {import('@prisma/client').Prisma.TransactionClient|import('@prisma/client').PrismaClient} [tx]
 * @returns {Promise<{ assets: Record<string, number>, assignment: number }>} the highest number each counter covers
 */
async function syncSequencesFromDb(tx = prisma) {
  // Sequential on purpose: inside an interactive transaction every statement shares one connection.
  const assets = await tx.asset.findMany({ select: { code: true } });
  const assignments = await tx.assignment.findMany({ select: { assignmentCode: true } });

  const synced = {};
  for (const [prefix, highest] of highestPerPrefix(assets.map((a) => a.code))) {
    await bumpSequence(prefix, highest, tx);
    synced[prefix] = highest;
  }
  const assignment = highestAssignmentNumber(assignments.map((a) => a.assignmentCode));
  if (assignment > 0) await raiseSequence(tx, ASSIGNMENT_SEQ, assignment);
  return { assets: synced, assignment };
}

/** Field definitions that apply to a category: its own plus the parent category's (subcategory inherits). */
async function fieldDefsFor(categoryId, tx = prisma) {
  const cat = await tx.assetCategory.findUnique({ where: { id: categoryId }, include: { parent: true } });
  if (!cat) return null;
  const ids = [cat.id, ...(cat.parentId ? [cat.parentId] : [])];
  const fields = await tx.assetCategoryField.findMany({ where: { categoryId: { in: ids } }, orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }] });
  return { category: cat, fields };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Validate & normalise one custom value against its definition. Returns the JSON value to store (null = clear). */
function coerceFieldValue(def, raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const fail = (msg) => badRequest(`Custom field "${def.key}": ${msg}`);
  switch (def.type) {
    case 'string':
    case 'textarea':
      if (typeof raw !== 'string') throw fail('must be a string');
      if (raw.length > (def.type === 'string' ? 500 : 5000)) throw fail('too long');
      return raw.trim();
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      if (!Number.isFinite(n)) throw fail('must be a number');
      return n;
    }
    case 'boolean':
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true' || raw === 'false') return raw === 'true';
      throw fail('must be a boolean');
    case 'date':
      if (typeof raw !== 'string' || !ISO_DATE.test(raw) || Number.isNaN(Date.parse(raw))) throw fail('must be an ISO date (YYYY-MM-DD)');
      return raw;
    case 'select': {
      const opts = Array.isArray(def.options) ? def.options : [];
      if (typeof raw !== 'string' || !opts.includes(raw)) throw fail(`must be one of: ${opts.join(', ')}`);
      return raw;
    }
    default:
      throw fail('unsupported field type');
  }
}

/**
 * Validate a { key: value } map against the category definitions.
 * @param partial when true (PATCH) required-ness is only checked for keys being cleared.
 * @returns array of { fieldId, value } (value null => delete)
 */
function resolveCustomFields(fields, input, { partial, existing = {} }) {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const unknown = Object.keys(input ?? {}).filter((k) => !byKey.has(k));
  if (unknown.length) throw badRequest(`Unknown custom field(s) for this category: ${unknown.join(', ')}`);

  const out = [];
  for (const def of fields) {
    const provided = input && Object.prototype.hasOwnProperty.call(input, def.key);
    if (!provided) {
      if (!partial && def.required) throw badRequest(`Custom field "${def.key}" (${def.label}) is required`);
      continue;
    }
    const value = coerceFieldValue(def, input[def.key]);
    if (value === null && def.required) throw badRequest(`Custom field "${def.key}" (${def.label}) is required`);
    out.push({ fieldId: def.id, value });
  }
  return out;
}

async function writeCustomFields(tx, assetId, entries) {
  for (const { fieldId, value } of entries) {
    if (value === null) await tx.assetCustomFieldValue.deleteMany({ where: { assetId, fieldId } });
    else
      await tx.assetCustomFieldValue.upsert({
        where: { assetId_fieldId: { assetId, fieldId } },
        create: { assetId, fieldId, value },
        update: { value },
      });
  }
}

/** Shape EAV rows as { key: value } plus definitions. */
function shapeCustomFields(fields, values) {
  const byField = new Map(values.map((v) => [v.fieldId, v.value]));
  const map = {};
  for (const f of fields) map[f.key] = byField.get(f.id) ?? null;
  return map;
}

module.exports = {
  nextCode,
  bumpSequence,
  syncSequencesFromDb,
  fieldDefsFor,
  resolveCustomFields,
  writeCustomFields,
  shapeCustomFields,
  coerceFieldValue,
};
