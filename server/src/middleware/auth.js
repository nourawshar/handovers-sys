'use strict';
const prisma = require('../db');
const { unauthorized, keyed } = require('../utils/errors');
const { ERROR_KEYS: K } = require('../utils/errorKeys');
const { ACCESS_COOKIE, verifyAccessToken } = require('../utils/tokens');

/**
 * Authenticates via the HttpOnly access cookie, or `Authorization: Bearer <jwt>` (API clients).
 * Re-loads the user so deactivation / role / room changes take effect immediately.
 */
async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization;
    const token = req.cookies?.[ACCESS_COOKIE] ?? (header?.startsWith('Bearer ') ? header.slice(7) : null);
    if (!token) throw unauthorized();

    let payload;
    try {
      payload = verifyAccessToken(token);
    } catch (e) {
      const expired = e.name === 'TokenExpiredError';
      throw keyed.unauthorized(expired ? K.sessionExpired : K.invalidToken, undefined, expired ? 'TOKEN_EXPIRED' : 'UNAUTHORIZED');
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, username: true, fullName: true, role: true, roomId: true, scope: true, isActive: true },
    });
    if (!user || !user.isActive) throw keyed.unauthorized(K.accountDisabled);
    req.user = user;
    next();
  } catch (e) {
    next(e);
  }
}

module.exports = { authenticate };
