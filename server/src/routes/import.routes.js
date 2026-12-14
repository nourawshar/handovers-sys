'use strict';
/**
 * Phase 14 — card BE-X: Excel templates + import (docs/PHASE_14_BACKUP_IMPORT.md §C).
 * Phase 24 — card BE-24B: the import is an upsert (docs/PHASE_24_IMPORT_COLUMNS.md §2).
 * Phase 27 — the `accounts` sheet (Kind / Identifier / … / Password) joins assets and employees.
 *
 *   GET  /import/template?type=assets|employees|accounts&categoryId=&lang=en|tr|ar   → .xlsx download
 *   POST /import/preview   multipart: file, type, categoryId?, matchExisting?, restoreArchived?, matchByName?
 *                                                                          → per-row create/update/error/skipped
 *   POST /import/apply     multipart: (same fields)                         → { created, updated, restored, skipped, errors, warnings }
 *
 * Assets and employees are ADMIN only: an import writes whole records (the spec header of Phase 14). The accounts
 * sheet is open to MANAGER too — credentials are the one area the owner lets a manager bulk-edit (Phase 21's bulk
 * account actions have the same ADMIN / MANAGER rule).
 */
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const config = require('../config');
const { asyncHandler, badRequest, forbidden, keyed } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const { validate } = require('../middleware/validate');
const { audit } = require('../services/audit.service');
const svc = require('../services/import.service');

const router = express.Router();

/** Which role may import which sheet. Anything unlisted falls back to ADMIN — the phase-14 rule. */
const IMPORT_ROLES = { accounts: ['ADMIN', 'MANAGER'] };

/**
 * Role guard, type-aware. The type lives in the query for the template and in the multipart body for preview/apply
 * (so this middleware runs AFTER the upload there — `authenticate` already ran globally).
 */
const mayImport = (req, res, next) => {
  const type = req.validQuery?.type ?? req.query?.type ?? req.body?.type;
  const roles = IMPORT_ROLES[type] ?? ['ADMIN'];
  return roles.includes(req.user?.role) ? next() : next(forbidden());
};

const XLSX_MIME = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
];

/** The workbook buffer stays in memory; the service sniffs the ZIP magic before parsing it. */
const uploadXlsx = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    if (XLSX_MIME.includes(file.mimetype) || /\.xlsx$/i.test(file.originalname || '')) return cb(null, true);
    cb(badRequest(errorText(K.importUploadExpected), undefined, { key: K.importUploadExpected }));
  },
});

/** Multipart sends strings: an empty categoryId field means "none", not an invalid uuid. */
const optionalUuid = z.preprocess((v) => (v === '' || v === null ? undefined : v), z.uuid().optional());

/** Phase 24 §2 — what a row whose asset already exists does: refresh it (default) or refuse it as before. */
const matchExisting = z.enum(['update', 'reject']).default('update');

/** multipart sends "true"/"false" text; anything but an explicit yes is off (the default is off). */
const flag = (v) =>
  v === undefined || v === null || v === ''
    ? false
    : typeof v === 'boolean'
      ? v
      : ['true', '1', 'yes', 'on'].includes(String(v).trim().toLowerCase());

const restoreArchived = z.preprocess(flag, z.boolean());

/** Phase 24 §4 — the opt-in name pass for rows without a match key: on only when the client asks for it. */
const matchByName = z.preprocess(flag, z.boolean());

const templateQuery = z.object({
  type: z.enum(['assets', 'employees', 'accounts']),
  categoryId: optionalUuid,
  lang: z.enum(svc.LANGS).default('en'),
});

const uploadBody = z.object({
  type: z.enum(['assets', 'employees', 'accounts']),
  categoryId: optionalUuid,
  matchExisting,
  restoreArchived,
  matchByName,
});

router.get(
  '/template',
  validate({ query: templateQuery }),
  mayImport,
  asyncHandler(async (req, res) => {
    const { type, categoryId, lang } = req.validQuery;
    const { buffer, filename } = await svc.buildTemplate({ type, categoryId, lang });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  }),
);

router.post(
  '/preview',
  uploadXlsx.single('file'),
  validate({ body: uploadBody }),
  mayImport,
  asyncHandler(async (req, res) => {
    if (!req.file) throw keyed.badRequest(K.importNoWorkbook);
    const data = await svc.preview({
      type: req.body.type,
      categoryId: req.body.categoryId,
      buffer: req.file.buffer,
      matchExisting: req.body.matchExisting,
      restoreArchived: req.body.restoreArchived,
      matchByName: req.body.matchByName,
    });
    res.json({ data: { ...data, fileName: req.file.originalname, sizeBytes: req.file.size } });
  }),
);

router.post(
  '/apply',
  uploadXlsx.single('file'),
  validate({ body: uploadBody }),
  mayImport,
  asyncHandler(async (req, res) => {
    if (!req.file) throw keyed.badRequest(K.importNoWorkbook);
    const result = await svc.apply({
      type: req.body.type,
      categoryId: req.body.categoryId,
      buffer: req.file.buffer,
      matchExisting: req.body.matchExisting,
      restoreArchived: req.body.restoreArchived,
      matchByName: req.body.matchByName,
      actor: { id: req.user?.id ?? null, ip: req.ip },
    });
    // The accounts sheet has its own audit action (`accounts.import`) so a credentials import is findable apart
    // from an inventory import; the counts are the same ones the response carries. Never a password.
    const accountsSheet = req.body.type === 'accounts';
    await audit(req, accountsSheet ? 'accounts.import' : 'import.apply', accountsSheet ? 'Account' : 'Import', null, {
      type: req.body.type,
      categoryId: req.body.categoryId ?? null,
      fileName: req.file.originalname,
      created: result.created,
      updated: result.updated,
      restored: result.restored,
      skipped: result.skipped.length,
      errors: result.errors.length,
      matchExisting: req.body.matchExisting,
      restoreArchived: req.body.restoreArchived,
      matchByName: req.body.matchByName,
    });
    res.json({ data: result });
  }),
);

module.exports = router;
