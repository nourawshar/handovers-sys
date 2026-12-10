'use strict';
/**
 * Phase 14 — backup endpoints (docs/PHASE_14_BACKUP_IMPORT.md §A export, §B restore).
 *
 *   POST /backup/export   { passphrase (min 8), includePhotos, includePasswords, scope }
 *     → 200 application/octet-stream, Content-Disposition: attachment; filename="handovers-YYYY-MM-DD.hvsbackup"
 *   POST /backup/preview  multipart: file + passphrase
 *     → 200 { manifest, entities: { <type>: [{id,label,naturalKey,action,reason}] }, summary }
 *   POST /backup/apply    multipart: file + passphrase + decisions (JSON string)
 *     → 200 { created, updated, skipped, errors, warnings, counts }
 *
 * The whole file — account passwords and photos — moves in one encrypted download, so every endpoint here is
 * ADMIN-only and every run writes an audit row (§A "Every run writes an audit row"). The passphrase is never
 * stored, logged or put in the audit meta; without it the file cannot be read again.
 *
 * The export body is streamed: header, ciphertext chunks and the GCM tag, with Content-Length known up front.
 * The restore endpoints take the whole file in memory (multer memory storage + AES-GCM needs it anyway).
 */
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const { asyncHandler, forbidden, badRequest, AppError, keyed } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const { validate } = require('../middleware/validate');
const { audit } = require('../services/audit.service');
const backup = require('../services/backup.service');
const restore = require('../services/backupRestore.service');

const router = express.Router();

/** ADMIN only, per §A: a backup moves whole records and credentials. No capability in the README matrix grants it. */
function adminOnly(req, res, next) {
  if (req.user?.role === 'ADMIN') return next();
  return next(forbidden());
}

/**
 * `{ all: true }` or at least one non-empty id list. `all` never travels with ids — a scope that says
 * "everything" and also names three rooms has no defined meaning.
 */
const scopeSchema = z
  .object({
    all: z.boolean().optional(),
    roomIds: z.array(z.uuid(), { error: 'scope.roomIds must be a list of room ids' }).max(500).optional(),
    departmentIds: z.array(z.uuid(), { error: 'scope.departmentIds must be a list of department ids' }).max(500).optional(),
    assignmentIds: z.array(z.uuid(), { error: 'scope.assignmentIds must be a list of assignment ids' }).max(500).optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const lists = { roomIds: s.roomIds ?? [], departmentIds: s.departmentIds ?? [], assignmentIds: s.assignmentIds ?? [] };
    const named = Object.entries(lists).filter(([, ids]) => ids.length > 0);
    if (s.all === true) {
      if (named.length) {
        ctx.addIssue({ code: 'custom', path: ['all'], message: 'scope.all cannot be combined with roomIds, departmentIds or assignmentIds' });
      }
      return;
    }
    if (!named.length) {
      ctx.addIssue({ code: 'custom', path: ['all'], message: 'scope must be { all: true } or name at least one room, department or assignment' });
    }
  });

const exportBody = z
  .object({
    passphrase: z
      .string({ error: 'The passphrase is required' })
      .min(8, 'The passphrase must be at least 8 characters — it protects every password in the file')
      .max(200, 'The passphrase may be at most 200 characters'),
    includePhotos: z.boolean({ error: 'includePhotos must be true or false' }).default(false),
    includePasswords: z.boolean({ error: 'includePasswords must be true or false' }).default(false),
    scope: scopeSchema.default({ all: true }),
  })
  .strict();

router.post(
  '/export',
  adminOnly,
  validate({ body: exportBody }),
  asyncHandler(async (req, res) => {
    const { passphrase, includePhotos, includePasswords, scope } = req.body;
    const { zip, manifest } = await backup.buildBackup({ scope, includePhotos, includePasswords });

    // Audit before the first byte leaves: the download itself must never be the only trace of an export.
    await audit(req, 'backup.export', 'Backup', null, {
      scope: manifest.scope,
      counts: manifest.counts,
      includesPhotos: manifest.includesPhotos,
      includesPasswords: manifest.includesPasswords,
    });

    const filename = `handovers-${new Date().toISOString().slice(0, 10)}.hvsbackup`;
    res.status(200).set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(backup.encryptedLength(zip.length)),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    const stream = backup.createExportStream(zip, passphrase);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }),
);

/* ───────────────────────────── POST /backup/preview + /backup/apply (§B) ───────────────────────────── */

/** The file is a whole database (photos included): multer keeps it in memory for the AES-GCM open. */
const uploadBackup = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: restore.MAX_BACKUP_BYTES, files: 1 },
});

const passphraseField = z
  .string({ error: 'The passphrase is required' })
  .min(1, 'The passphrase is required')
  .max(200, 'The passphrase may be at most 200 characters');

const previewBody = z.object({ passphrase: passphraseField }).strict();
/** `decisions` travels as a JSON string in the multipart form: { "<entity>": { "<id>": "skip"|"update"|"new" } }. */
const applyBody = z
  .object({
    passphrase: passphraseField,
    decisions: z.string().max(4 * 1024 * 1024, 'The decisions payload is too large').optional(),
  })
  .strict();

const readDecisions = (raw) => {
  if (raw === undefined || raw === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', errorText(K.decisionsNotJson), [
      { path: 'decisions', message: 'Expected {"<entity>":{"<record id>":"skip|update|new"}}' },
    ], { key: K.decisionsNotJson });
  }
};

router.post(
  '/preview',
  adminOnly,
  uploadBackup.single('file'),
  validate({ body: previewBody }),
  asyncHandler(async (req, res) => {
    if (!req.file) throw keyed.badRequest(K.backupNoFile);
    const data = await restore.preview({ buffer: req.file.buffer, passphrase: req.body.passphrase });
    res.json({ data });
  }),
);

router.post(
  '/apply',
  adminOnly,
  uploadBackup.single('file'),
  validate({ body: applyBody }),
  asyncHandler(async (req, res) => {
    if (!req.file) throw keyed.badRequest(K.backupNoFile);
    const result = await restore.apply({
      buffer: req.file.buffer,
      passphrase: req.body.passphrase,
      decisions: readDecisions(req.body.decisions),
      actorId: req.user.id,
    });
    // One audit row per restore, with the counts — the restore is the only trace unless the owner keeps the file.
    await audit(req, 'backup.restore', 'Backup', null, {
      fileName: req.file.originalname,
      exportedAt: result.manifest?.exportedAt ?? null,
      scope: result.manifest?.scope ?? null,
      created: result.created,
      updated: result.updated,
      skipped: result.skipped,
      errors: result.errors.length,
      warnings: result.warnings.length,
      counts: result.counts,
    });
    res.json({ data: result });
  }),
);

module.exports = router;
