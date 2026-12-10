'use strict';
const { ZodError } = require('zod');
const { Prisma } = require('@prisma/client');
const multer = require('multer');
const { AppError } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const config = require('../config');

/**
 * A `details[]` entry may carry its own translatable identity (Phase 15): `{ path, message, key, params }`.
 * The middleware never invents one — a field keeps exactly the shape its thrower chose, so an unconverted
 * entry stays `{ path, message }` — but it guarantees `params` is an object whenever a `key` is present,
 * so a client can always interpolate without a null check. A non-array `details` (the 409s that carry a
 * plain object, e.g. `{ assetId, status, heldBy }`) is passed through untouched.
 */
function shapeDetails(details) {
  if (!Array.isArray(details)) return details;
  return details.map((entry) => {
    if (!entry || typeof entry !== 'object' || entry.key == null) return entry;
    return { ...entry, params: entry.params ?? {} };
  });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  let status = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Internal server error';
  let details;
  /** The translatable identity: present only when the thrower converted this error. */
  let key;
  let params;

  if (err instanceof AppError) {
    ({ status, code, message, details, key, params } = err);
  } else if (err instanceof ZodError) {
    status = 400;
    code = 'VALIDATION_ERROR';
    message = 'Request validation failed';
    details = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  } else if (err instanceof multer.MulterError) {
    status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    code = err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR';
    message =
      err.code === 'LIMIT_FILE_SIZE' ? `File exceeds the ${config.MAX_UPLOAD_MB} MB limit` : `Upload error: ${err.message}`;
  } else if (err instanceof Prisma.PrismaClientKnownRequestError) {
    switch (err.code) {
      case 'P2002': {
        status = 409;
        code = 'UNIQUE_VIOLATION';
        // Field names as the operator sees them, so the banner reads like a sentence, not like Prisma.
        const FIELDS = {
          imei: 'IMEI', serial_number: 'serial number', serialNumber: 'serial number',
          identifier: 'identifier', email: 'email', username: 'username', code: 'code', name: 'name',
        };
        const fields = [].concat(err.meta?.target ?? 'unique field').map((f) => FIELDS[f] ?? String(f));
        if (fields[0] === 'IMEI') {
          key = K.duplicateImei;
          params = { fields };
        } else {
          key = K.duplicateFieldTaken;
          params = { fields: fields.join(' and ') };
        }
        message = errorText(key, params);
        break;
      }
      case 'P2003':
        status = 409;
        code = 'FK_VIOLATION';
        message = 'Operation violates a relation (record is referenced or reference is missing)';
        break;
      case 'P2025':
        status = 404;
        code = 'NOT_FOUND';
        message = 'Record not found';
        break;
      default:
        break;
    }
  } else if (err?.type === 'entity.parse.failed') {
    status = 400;
    code = 'INVALID_JSON';
    message = 'Malformed JSON body';
  } else if (err?.type === 'entity.too.large') {
    status = 413;
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Request body too large';
  }

  if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}`, err);

  res.status(status).json({
    error: {
      code,
      message,
      ...(key != null ? { key } : {}),
      ...(params != null ? { params } : {}),
      ...(details ? { details: shapeDetails(details) } : {}),
    },
  });
}

function notFoundHandler(req, res) {
  // No key on purpose: an unknown route has one sentence the client shows as-is (the pre-Phase-15 fallback).
  res.status(404).json({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.originalUrl} not found` } });
}

module.exports = { errorHandler, notFoundHandler };
