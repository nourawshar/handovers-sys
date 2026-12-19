/**
 * Regression: GET /photos/:id/file must return the stored bytes.
 *
 * The suite previously asserted which Photo rows exist and who may see them, but never fetched the
 * binary. That gap let a production failure through where the route answered 404 "File missing on
 * disk" for a file that fs.existsSync and fs.access both confirmed — res.sendFile's own path rules
 * rejected it and reported only a bare 404. The route now pipes a read stream.
 *
 * Run against a scratch DB + server, as with phase8:
 *   DATABASE_URL='postgresql://postgres@localhost:5432/scratch?schema=public' PORT=3001 node src/server.js
 *   BASE_URL=http://localhost:3001 DATABASE_URL='…same…' node --test tests/phase32.photo-serve.test.js
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');

const BASE = `${process.env.BASE_URL}/api/v1`;
const DATABASE_URL = process.env.DATABASE_URL;
if (!BASE || !DATABASE_URL) {
  throw new Error('phase32.photo-serve.test.js needs BOTH BASE_URL and DATABASE_URL (the scratch DB that server uses)');
}

const prisma = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });

// 1x1 PNG — small, real, and its bytes are the assertion.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function login() {
  const r = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: process.env.SEED_ADMIN_PASSWORD || 'Admin#12345' }),
  });
  assert.equal(r.status, 200, 'admin login');
  return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

test('a stored photo streams back byte-for-byte, and is not served without a session', async () => {
  const uploadRoot = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));
  const rel = path.join('assets', '2026-12', `probe-${Date.now()}.png`);
  const abs = path.join(uploadRoot, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, PNG);

  const asset = await prisma.asset.findFirst({ select: { id: true } });
  assert.ok(asset, 'scratch DB must have at least one asset (run the seed)');

  const photo = await prisma.photo.create({
    data: { assetId: asset.id, path: rel, fileName: 'probe.png', mimeType: 'image/png', sizeBytes: PNG.length },
  });

  try {
    const cookie = await login();

    const res = await fetch(`${BASE}/photos/${photo.id}/file`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200, 'photo must stream');
    assert.equal(res.headers.get('content-type'), 'image/png');
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(PNG), `bytes must match (got ${body.length}, expected ${PNG.length})`);

    const anon = await fetch(`${BASE}/photos/${photo.id}/file`);
    assert.equal(anon.status, 401, 'no session, no image');
  } finally {
    await prisma.photo.delete({ where: { id: photo.id } }).catch(() => {});
    fs.rmSync(abs, { force: true });
    await prisma.$disconnect();
  }
});
