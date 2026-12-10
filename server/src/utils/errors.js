'use strict';
/**
 * The API's failure vocabulary. `message` stays a human English sentence (logs, curl, old clients); since
 * Phase 15 an error may also carry its translatable identity — `key` + `params` — which the error middleware
 * copies into the JSON envelope (docs/PHASE_15_OPERATIONS.md §1).
 *
 * Two ways to throw a converted error, both registry-driven so the English sentence is never typed twice:
 *
 *   const { conflict, fieldError, keyed } = require('../utils/errors');
 *   const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
 *
 *   // 1) the status/code the old helper had, message from the registry:
 *   throw keyed.conflict(K.backupEmailInUse, { email, assignmentCode },
 *     [fieldError('wa1BackupEmail', K.backupEmailInUse, { email, assignmentCode }, { assignmentCode })]);
 *
 *   // 2) an explicit message (an unconverted error, or one whose text is composed elsewhere):
 *   throw conflict('Something happened', details, { key: K.someKey, params: {...} });
 */
const { ERROR_KEYS: K, errorText } = require('./errorKeys');

class AppError extends Error {
  constructor(status, code, message, details, identity) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    const { key, params } = identity ?? {};
    if (key !== undefined) this.key = key;
    if (params !== undefined) this.params = params;
  }
}

/** The registry text for `key` plus the identity every converted error carries. */
const identityOf = (key, params) => ({ key, params: params ?? {} });

const badRequest = (msg = 'Bad request', details, identity) => new AppError(400, 'BAD_REQUEST', msg, details, identity);

/** `unauthorized()` defaults to the "sign in first" message and its key; a caller may name its own code. */
const unauthorized = (msg, code = 'UNAUTHORIZED', identity) => {
  if (msg === undefined) return new AppError(401, code, errorText(K.authRequired), undefined, identityOf(K.authRequired));
  return new AppError(401, code, msg, undefined, identity);
};

/** `forbidden()` sends the one permission message — and therefore the one key. */
const forbidden = (msg, identity) => {
  if (msg === undefined) return new AppError(403, 'FORBIDDEN', errorText(K.forbidden), undefined, identityOf(K.forbidden));
  return new AppError(403, 'FORBIDDEN', msg, undefined, identity);
};

/** `notFound('Asset')` keeps composing "<what> not found"; pass `{ key }` to make it translatable. */
const notFound = (what = 'Resource', identity) => new AppError(404, 'NOT_FOUND', `${what} not found`, undefined, identity);

const conflict = (msg = 'Conflict', details, identity) => new AppError(409, 'CONFLICT', msg, details, identity);

/**
 * The registry-driven twins of the helpers above: same status and code, but the message IS the registry
 * text for `key`, so a call site cannot drift from the registry.
 */
const keyed = {
  /** The general form — a status/code pair this module owns (e.g. 400 INVALID_BACKUP). */
  error: (status, code, key, params, details) => new AppError(status, code, errorText(key, params), details, identityOf(key, params)),
  badRequest: (key, params, details) => new AppError(400, 'BAD_REQUEST', errorText(key, params), details, identityOf(key, params)),
  unauthorized: (key, params, code = 'UNAUTHORIZED') =>
    new AppError(401, code, errorText(key, params), undefined, identityOf(key, params)),
  forbidden: (key = K.forbidden, params) => new AppError(403, 'FORBIDDEN', errorText(key, params), undefined, identityOf(key, params)),
  notFound: (key, params) => new AppError(404, 'NOT_FOUND', errorText(key, params), undefined, identityOf(key, params)),
  conflict: (key, params, details) => new AppError(409, 'CONFLICT', errorText(key, params), details, identityOf(key, params)),
};

/**
 * One entry of a `details[]` array that is translatable on its own (a per-field failure). The message comes
 * from the same registry, so a field error and its envelope sentence share one text.
 * `extra` keeps the shape callers already send (e.g. `{ assignmentCode }`), so no existing client breaks.
 */
const fieldError = (path, key, params, extra) => ({
  path,
  message: errorText(key, params),
  key,
  params: params ?? {},
  ...extra,
});

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

module.exports = { AppError, badRequest, unauthorized, forbidden, notFound, conflict, keyed, fieldError, asyncHandler };
