#!/usr/bin/env node
/**
 * Rotate CREDENTIALS_ENC_KEY without losing a single account password.
 *
 * Account passwords are stored as AES-256-GCM blobs under one 32-byte key. Changing the key alone
 * makes every stored blob undecryptable — silently, because the rest of the row still renders. This
 * script decrypts each blob with the OLD key and rewrites it under the NEW key, in ONE transaction,
 * and verifies each rewrite before committing.
 *
 * Usage (from server/, with the API STOPPED so nothing writes during the swap):
 *
 *   OLD_KEY=<64 hex> NEW_KEY=<64 hex> node scripts/rotate-credentials-key.js
 *
 *   ... add --dry-run to count and verify without writing.
 *
 * Afterwards: put NEW_KEY in .env, start the API, and confirm one account's password reveals.
 * A row that cannot be decrypted with OLD_KEY is reported and aborts the run — better to stop with
 * the old key intact than to half-rotate a set of credentials.
 */
'use strict';
const crypto = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const VERSION = 'v1';
const HEX64 = /^[0-9a-fA-F]{64}$/;

const decryptWith = (keyBuf, payload) => {
  const [ver, b64] = String(payload).split(':');
  if (ver !== VERSION || !b64) throw new Error('unsupported ciphertext format');
  const raw = Buffer.from(b64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
};

const encryptWith = (keyBuf, plaintext) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return `${VERSION}:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
};

async function main() {
  const oldKey = process.env.OLD_KEY;
  const newKey = process.env.NEW_KEY;
  const dryRun = process.argv.includes('--dry-run');

  if (!HEX64.test(oldKey ?? '')) throw new Error('OLD_KEY must be 64 hex characters');
  if (!HEX64.test(newKey ?? '')) throw new Error('NEW_KEY must be 64 hex characters');
  if (oldKey.toLowerCase() === newKey.toLowerCase()) throw new Error('OLD_KEY and NEW_KEY are the same — nothing to do');

  const oldBuf = Buffer.from(oldKey, 'hex');
  const newBuf = Buffer.from(newKey, 'hex');
  const prisma = new PrismaClient();

  try {
    const accounts = await prisma.account.findMany({ select: { id: true, identifier: true, kind: true, passwordEnc: true } });
    console.log(`accounts: ${accounts.length}`);

    // 1. Decrypt everything FIRST. A failure here means the old key is wrong, and nothing has been written.
    const plan = [];
    for (const a of accounts) {
      try {
        const plain = decryptWith(oldBuf, a.passwordEnc);
        plan.push({ ...a, plain });
      } catch {
        throw new Error(`cannot decrypt ${a.kind} ${a.identifier} (${a.id}) with OLD_KEY — nothing was written`);
      }
    }
    console.log(`decrypted with OLD_KEY: ${plan.length}/${accounts.length}`);

    if (dryRun) {
      console.log('dry run — no writes performed');
      return;
    }

    // 2. Rewrite all of them under the new key in one transaction, then read back and verify.
    await prisma.$transaction(async (tx) => {
      for (const p of plan) {
        const reEnc = encryptWith(newBuf, p.plain);
        if (decryptWith(newBuf, reEnc) !== p.plain) throw new Error(`round-trip check failed for ${p.identifier}`);
        await tx.account.update({ where: { id: p.id }, data: { passwordEnc: reEnc } });
      }
    });
    console.log(`re-encrypted under NEW_KEY: ${plan.length}`);

    const after = await prisma.account.findMany({ select: { identifier: true, passwordEnc: true } });
    for (const a of after) decryptWith(newBuf, a.passwordEnc); // throws if any row missed the swap
    console.log(`verified: all ${after.length} rows decrypt with NEW_KEY`);
    console.log('Now put NEW_KEY into .env and restart the API.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(`FAILED: ${e.message}`);
  process.exit(1);
});
