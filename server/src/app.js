'use strict';
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const config = require('./config');
const prisma = require('./db');
const { errorHandler, notFoundHandler } = require('./middleware/error');
const { authenticate } = require('./middleware/auth');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.TRUST_PROXY) app.set('trust proxy', config.TRUST_PROXY);

  app.use(
    helmet({
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      hsts: config.isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
    }),
  );
  app.use(cors({ origin: config.corsOrigins, credentials: true }));
  if (config.NODE_ENV !== 'test') app.use(morgan(config.isProd ? 'combined' : 'dev'));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  // Public
  app.get('/health', async (req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'degraded' });
    }
  });
  app.use('/api/v1/auth', require('./routes/auth.routes'));

  // Everything below requires a valid session; each route then declares its capability (RBAC, §9).
  const api = express.Router();
  api.use(authenticate);
  api.use('/users', require('./routes/users.routes'));
  api.use('/asset-categories', require('./routes/categories.routes'));
  api.use('/assets', require('./routes/assets.routes'));
  api.use('/accounts', require('./routes/accounts.routes'));
  api.use('/assignments', require('./routes/assignments.routes')); // BE-1 core: list/detail/create/phone/activate
  api.use('/assignments', require('./routes/returns.routes')); // BE-2 return + BE-3 assignment timeline (Phase 2)
  api.use('/assignments', require('./routes/assignment-import.routes')); // Phase 26 BE-26A — the proposal → DRAFT import (/import/preview + /import/apply)
  api.use('/reports', require('./routes/reports.routes')); // BE-4 reports + export (Phase 4)
  api.use('/photos', require('./routes/photos.routes'));
  api.use('/rooms', require('./routes/rooms.routes')); // BE-7 rooms CRUD (Phase 5) — mounted before lookups
  api.use('/employees', require('./routes/employees.routes')); // BE-6 employees CRUD (Phase 5) — mounted before lookups
  api.use('/departments', require('./routes/departments.routes')); // BE-9 departments CRUD (SIM/WhatsApp corrections)
  api.use('/audit-logs', require('./routes/audit-logs.routes')); // BE-17 audit trail (ADMIN only)
  api.use('/scan', require('./routes/scan.routes')); // Phase 11 Q1 — the scanner's one resolution endpoint
  api.use('/settings', require('./routes/settings.routes')); // Phase 12 BE-L — label designer settings (no /settings mount existed before)
  api.use('/backup', require('./routes/backup.routes')); // Phase 14 BE-B1 — encrypted .hvsbackup export (/preview + /apply land here too)
  api.use('/import', require('./routes/import.routes')); // Phase 14 BE-X — Excel templates + import (assets, employees)
  api.use('/admin', require('./routes/admin.routes')); // Phase 15 BE-A — safe purge (preview + apply, ADMIN only)
  api.use('/search', require('./routes/search.routes')); // Phase 15 BE-W — global search for the command palette
  api.use('/attention', require('./routes/attention.routes')); // Phase 15 BE-W — dashboard "Needs attention" panel
  api.use('/dashboard', require('./routes/dashboard.routes')); // Phase 20 BE-20A — the whole dashboard in one request (/dashboard/summary)
  api.use('/', require('./routes/lookups.routes')); // /work-identities (read-only)
  app.use('/api/v1', api);

  /**
   * Production SPA. In development Vite owns the UI on :5173 and WEB_DIST is unset, so nothing here
   * runs; the container sets WEB_DIST=/app/web/dist and this makes the API and the UI one origin —
   * which is also what keeps the session cookie simple behind the reverse proxy.
   *
   * The API's CSP (`default-src 'none'`) is right for JSON and would block the app's own scripts,
   * so the shell gets its own policy. A missing static file falls through to the 404 handler instead
   * of being answered with index.html — a typo in an asset path should look like a typo.
   */
  const webDist = process.env.WEB_DIST;
  if (webDist) {
    const path = require('path');
    const fs = require('fs');
    const indexHtml = path.join(webDist, 'index.html');
    if (!fs.existsSync(indexHtml)) throw new Error(`WEB_DIST is set but ${indexHtml} does not exist`);

    // `redirect: false` is load-bearing: Vite emits its bundle into dist/assets, and the app itself has
    // a page at /assets. With the default, express answers GET /assets with a 301 to /assets/ and the
    // asset list never renders in production. No redirect → the shell serves the route, while real
    // files under /assets/ still come from the folder.
    app.use(express.static(webDist, { index: false, redirect: false, maxAge: '1h', etag: true }));
    const shellCsp = [
      "default-src 'self'",
      "base-uri 'self'",
      "img-src 'self' data: blob:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      "connect-src 'self'",
      "font-src 'self' data:",
      "frame-ancestors 'none'",
    ].join('; ');
    const isShellRequest = (req) => req.method === 'GET' && !req.path.startsWith('/api/');
    app.use((req, res, next) => {
      if (isShellRequest(req)) res.setHeader('Content-Security-Policy', shellCsp);
      next();
    });
    app.use((req, res, next) => {
      if (!isShellRequest(req)) return next();
      if (/\.[a-z0-9]+$/i.test(req.path)) return next(); // a missing asset is a 404, not the shell
      res.sendFile(indexHtml);
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
