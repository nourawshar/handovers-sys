'use strict';
/**
 * Phase 26 — card BE-26A: the approved assignment proposal → DRAFT handovers.
 *
 *   POST /api/v1/assignments/import/preview   multipart: file (xlsx)  → per-line report, nothing written
 *   POST /api/v1/assignments/import/apply     multipart: file (xlsx)  → { created, drafts, summary }
 *
 * Both are ADMIN / MANAGER only (`reports:export`, the same guard as the asset export): importing handovers
 * is an administrative action, and a TEAM_LEADER must get a 403. The upload handling is the asset import's
 * own — multipart field `file`, an in-memory workbook, the same MIME sniff and size limit — because this is
 * the same kind of request (one .xlsx, no other fields).
 *
 * Nothing here activates anything: apply creates DRAFTS, and the ordinary POST /assignments/:id/activate
 * is what hands an asset over later.
 */
const express = require('express');
const multer = require('multer');
const config = require('../config');
const { asyncHandler, badRequest, keyed } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const { requireCapability } = require('../middleware/rbac');
const { audit } = require('../services/audit.service');
const svc = require('../services/assignmentImport.service');

const router = express.Router();

/** ADMIN + MANAGER; TEAM_LEADER / CALL_CENTER_MANAGER get the one FORBIDDEN answer. */
const mayImport = requireCapability('reports:export');

/** Mirrors import.routes.js: an .xlsx is a ZIP, and browsers are inconsistent about its MIME type. */
const XLSX_MIME = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
];

const uploadXlsx = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    if (XLSX_MIME.includes(file.mimetype) || /\.xlsx$/i.test(file.originalname || '')) return cb(null, true);
    cb(badRequest(errorText(K.importUploadExpected), undefined, { key: K.importUploadExpected }));
  },
});

router.post(
  '/import/preview',
  mayImport,
  uploadXlsx.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw keyed.badRequest(K.importNoWorkbook);
    const data = await svc.preview(req.file.buffer);
    res.json({ data: { ...data, fileName: req.file.originalname, sizeBytes: req.file.size } });
  }),
);

router.post(
  '/import/apply',
  mayImport,
  uploadXlsx.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw keyed.badRequest(K.importNoWorkbook);
    const result = await svc.applyProposal(req.file.buffer, req.user.id);
    // One audit row for the whole import: what was imported and how much of it (never the file itself).
    await audit(req, 'assignments.import', 'Assignment', null, {
      fileName: req.file.originalname,
      created: result.created,
      phoneDrafts: result.phoneDrafts,
      assetDrafts: result.assetDrafts,
      accessoriesAttached: result.accessoriesAttached,
      summary: result.summary,
      lines: result.drafts.map((d) => ({ line: d.line, code: d.assignmentCode })),
    });
    res.json({ data: result });
  }),
);

module.exports = router;
