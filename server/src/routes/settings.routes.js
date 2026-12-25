'use strict';
/**
 * Phase 12 BE-L — the label designer's settings, shared from the database (docs/PHASE_12_LABEL_DESIGNER.md).
 *
 *   GET /settings/label         any signed-in user → the saved settings, or LABEL_SETTINGS_DEFAULTS
 *   PUT /settings/label         ADMIN → validates and upserts the row { key: 'label' }
 *   GET /settings/label/fields  any signed-in user → every custom category column, grouped by key
 *
 * Owner decisions (fixed): settings live in the database and apply to every machine; BOTH asset and
 * assignment stickers follow the design (assignment stickers joined in 5b06f08 — they used to keep a
 * fixed 50 × 25 layout). Geometry is stored as sent (rows are derived by the clients, never stored).
 * The defaults live in ONE exported
 * constant so the route, the tests and the frontend fallback agree.
 */
const express = require('express');
const { z } = require('zod');
const prisma = require('../db');
const { AppError, asyncHandler } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const { validate } = require('../middleware/validate');
const { requireCapability } = require('../middleware/rbac');
const { audit } = require('../services/audit.service');

const router = express.Router();
/** Every signed-in role may read the settings (the label panel is read-only for non-admins). */
const read = requireCapability('inventory:read');
/** Only ADMIN — the label design is shared by every machine. */
const write = requireCapability('inventory:write');

/** The single row this module owns in AppSetting. */
const LABEL_KEY = 'label';

const PRESETS = ['50x25', '70x40', '38x21.5', 'custom'];
const MAX_CUSTOM_KEYS = 40;

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** The defaults from the contract — 50 × 25 mm, 3 per row, QR 22 mm with the code under it, name/serial/IMEI on. */
const LABEL_SETTINGS_DEFAULTS = deepFreeze({
  paper: { preset: '50x25', widthMm: 50, heightMm: 25, columns: 3, gapMm: 1, marginMm: 10 },
  qr: { sizeMm: 22, codeUnderQr: true },
  fields: { name: true, serialNumber: true, imei: true, customKeys: [] },
});

/** Saved rows are filled in from the defaults, so a row written before a future setting existed still answers
 *  with a complete object. A full save returns itself unchanged. */
function withDefaults(saved) {
  const s = saved && typeof saved === 'object' ? saved : {};
  return {
    paper: { ...LABEL_SETTINGS_DEFAULTS.paper, ...(s.paper ?? {}) },
    qr: { ...LABEL_SETTINGS_DEFAULTS.qr, ...(s.qr ?? {}) },
    fields: {
      ...LABEL_SETTINGS_DEFAULTS.fields,
      ...(s.fields ?? {}),
      customKeys: Array.isArray(s.fields?.customKeys) ? s.fields.customKeys : [],
    },
  };
}

/* ───────────────────────────── validation (ranges from the contract) ───────────────────────────── */

const mm = (min, max, what) =>
  z
    .number({ error: `${what} must be a number in mm` })
    .finite(`${what} must be a number in mm`)
    .min(min, `${what} must be at least ${min} mm`)
    .max(max, `${what} must be at most ${max} mm`);

const paperSchema = z
  .object({
    preset: z.enum(PRESETS, { error: `Unknown paper preset. Allowed: ${PRESETS.join(', ')}` }),
    widthMm: mm(20, 210, 'paper.widthMm'),
    heightMm: mm(12, 120, 'paper.heightMm'),
    columns: z
      .number({ error: 'paper.columns must be a whole number' })
      .int('paper.columns must be a whole number')
      .min(1, 'paper.columns must be between 1 and 6')
      .max(6, 'paper.columns must be between 1 and 6'),
    gapMm: mm(0, 10, 'paper.gapMm'),
    marginMm: mm(0, 25, 'paper.marginMm'),
  })
  .strict();

const qrSchema = z
  .object({
    sizeMm: mm(12, 40, 'qr.sizeMm'),
    codeUnderQr: z.boolean({ error: 'qr.codeUnderQr must be true or false' }),
  })
  .strict();

const fieldsSchema = z
  .object({
    name: z.boolean({ error: 'fields.name must be true or false' }),
    serialNumber: z.boolean({ error: 'fields.serialNumber must be true or false' }),
    imei: z.boolean({ error: 'fields.imei must be true or false' }),
    customKeys: z
      .array(z.string().trim().min(1, 'fields.customKeys must not contain an empty key').max(50), {
        error: 'fields.customKeys must be a list of column keys',
      })
      .max(MAX_CUSTOM_KEYS, `fields.customKeys may hold at most ${MAX_CUSTOM_KEYS} keys`)
      .refine((keys) => new Set(keys).size === keys.length, 'fields.customKeys must not repeat a key'),
  })
  .strict();

const labelSettingsSchema = z
  .object({ paper: paperSchema, qr: qrSchema, fields: fieldsSchema })
  .strict()
  .superRefine((s, ctx) => {
    // The QR must fit on the sticker with 1 mm of paper on each side: qr ≤ height − 2 (contract).
    if (s.qr.sizeMm > s.paper.heightMm - 2) {
      ctx.addIssue({
        code: 'custom',
        path: ['qr', 'sizeMm'],
        message: `qr.sizeMm must be at most ${s.paper.heightMm - 2} mm on a ${s.paper.heightMm} mm high label (QR ≤ height − 2)`,
      });
    }
  });

/** Every custom key must be a column defined on some category — otherwise the sticker would print nothing.
 *  The 400 names each unknown key and points the UI at the field, like a zod failure would. */
async function assertCustomKeysExist(keys) {
  if (!keys.length) return;
  const rows = await prisma.assetCategoryField.findMany({
    where: { key: { in: [...new Set(keys)] } },
    select: { key: true },
    distinct: ['key'],
  });
  const known = new Set(rows.map((r) => r.key));
  const unknown = keys.filter((k) => !known.has(k));
  if (unknown.length) {
    // One key per cardinality, so the English sentence (and its translation) is never assembled in code.
    const single = unknown.length === 1;
    const key = single ? K.labelCustomFieldUnknown : K.labelCustomFieldsUnknown;
    const params = single
      ? { field: unknown[0] }
      : { fields: unknown.map((k) => `"${k}"`).join(', ') };
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      errorText(key, params),
      unknown.map((field) => ({ path: 'fields.customKeys', message: errorText(K.labelCustomFieldUnknown, { field }), key: K.labelCustomFieldUnknown, params: { field } })),
      { key, params },
    );
  }
}

/* ───────────────────────────── routes ───────────────────────────── */

// GET /settings/label — the saved settings, or the defaults when nothing was ever saved.
router.get(
  '/label',
  read,
  asyncHandler(async (req, res) => {
    const row = await prisma.appSetting.findUnique({ where: { key: LABEL_KEY } });
    res.json({ data: row ? withDefaults(row.value) : LABEL_SETTINGS_DEFAULTS });
  }),
);

// PUT /settings/label — validate, then upsert the one row; answers with what was saved.
router.put(
  '/label',
  write,
  validate({ body: labelSettingsSchema }),
  asyncHandler(async (req, res) => {
    const value = req.body;
    await assertCustomKeysExist(value.fields.customKeys);
    const row = await prisma.appSetting.upsert({
      where: { key: LABEL_KEY },
      create: { key: LABEL_KEY, value },
      update: { value },
    });
    await audit(req, 'settings.label.update', 'AppSetting', LABEL_KEY, { paper: value.paper, qr: value.qr, fields: value.fields });
    res.json({ data: row.value });
  }),
);

// GET /settings/label/fields — the checkbox source: every custom column on any category, one entry per key,
// with the names of the categories that define it. Sorted by label for a stable panel.
router.get(
  '/label/fields',
  read,
  asyncHandler(async (req, res) => {
    const rows = await prisma.assetCategoryField.findMany({
      select: { key: true, label: true, type: true, category: { select: { name: true } } },
      orderBy: [{ label: 'asc' }, { key: 'asc' }],
    });
    const byKey = new Map();
    for (const row of rows) {
      // Same key on several categories (e.g. `model` on Laptops, Computers and Printers) is ONE checkbox;
      // rows are label-ordered, so the first (alphabetically smallest) label/type wins deterministically.
      let entry = byKey.get(row.key);
      if (!entry) {
        entry = { key: row.key, label: row.label, type: row.type, categories: [] };
        byKey.set(row.key, entry);
      }
      const name = row.category?.name;
      if (name && !entry.categories.includes(name)) entry.categories.push(name);
    }
    const data = [...byKey.values()]
      .map((entry) => ({ ...entry, categories: entry.categories.sort((a, b) => a.localeCompare(b)) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    res.json({ data });
  }),
);

module.exports = router;
// The defaults are exported next to the router so app.js keeps mounting the module directly.
module.exports.LABEL_SETTINGS_DEFAULTS = LABEL_SETTINGS_DEFAULTS;
