'use strict';
/**
 * Phase 14 — card BE-X: Excel templates + import (docs/PHASE_14_BACKUP_IMPORT.md §C).
 * Phase 24 — card BE-24B: the import is an upsert (docs/PHASE_24_IMPORT_COLUMNS.md §2).
 *
 *   GET  /import/template?type=assets|employees&categoryId=&lang=en|tr|ar   → .xlsx download
 *   POST /import/preview   multipart: file, type, categoryId?, matchExisting?, restoreArchived?, matchByName?
 *                                                                          → per-row create/update/error/skipped
 *   POST /import/apply     multipart: (same fields)                         → { created, updated, restored, skipped, errors, warnings }
 *
 * All four are ADMIN only: an import writes whole records (the spec header of Phase 14).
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

/** Nothing here is role-scoped: importing is an administrative action (Phase 14 header: ADMIN only). */
const adminOnly = (req, res, next) => (req.user?.role === 'ADMIN' ? next() : next(forbidden()));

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
  type: z.enum(['assets', 'employees']),
  categoryId: optionalUuid,
  lang: z.enum(svc.LANGS).default('en'),
});

const uploadBody = z.object({
  type: z.enum(['assets', 'employees']),
  categoryId: optionalUuid,
  matchExisting,
  restoreArchived,
  matchByName,
});

router.get(
  '/template',
  adminOnly,
  validate({ query: templateQuery }),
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
  adminOnly,
  uploadXlsx.single('file'),
  validate({ body: uploadBody }),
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
  adminOnly,
  uploadXlsx.single('file'),
  validate({ body: uploadBody }),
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
    await audit(req, 'import.apply', 'Import', null, {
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
