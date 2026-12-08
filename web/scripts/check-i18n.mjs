#!/usr/bin/env node
/**
 * Phase 13 — key parity guard: every key of `en` (the source of truth) must exist in `tr` and `ar`.
 *
 *   node scripts/check-i18n.mjs        # exits 1 when a key is missing
 *
 * Plural suffixes are compared by base key: `items_one`/`items_other` in English, and whatever set of
 * CLDR forms Arabic needs (`_zero/_one/_two/_few/_many/_other`), all count as the same key.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'locales')
const LANGUAGES = ['en', 'tr', 'ar']
const SOURCE = 'en'
const PLURAL = /_(zero|one|two|few|many|other)$/

/** Flatten a namespace JSON into `dotted.key` → value. */
function flatten(obj, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out)
    else out.set(key, v)
  }
  return out
}

const base = (key) => key.replace(PLURAL, '')

const namespaces = readdirSync(join(root, SOURCE)).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
let failures = 0
const rows = []

for (const ns of namespaces) {
  const tables = {}
  for (const lng of LANGUAGES) {
    const file = join(root, lng, `${ns}.json`)
    let raw = {}
    try {
      if (statSync(file).isFile()) raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      console.error(`✗ ${lng}/${ns}.json is missing or not valid JSON`)
      failures++
    }
    tables[lng] = flatten(raw)
  }

  const sourceKeys = new Set([...tables[SOURCE].keys()].map(base))
  const counts = {}
  for (const lng of LANGUAGES) {
    const own = new Set([...tables[lng].keys()].map(base))
    counts[lng] = { keys: own.size, leaf: tables[lng].size }
    const missing = [...sourceKeys].filter((k) => !own.has(k))
    if (missing.length) {
      console.error(`✗ ${lng}/${ns}: missing ${missing.length} — ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''}`)
      failures += missing.length
    }
  }
  const extra = [...new Set([...tables[SOURCE].keys()].map(base))].length
  rows.push({ ns, en: counts.en, tr: counts.tr, ar: counts.ar, extra })
}

console.log('namespace    keys   en(leaves)  tr(leaves)  ar(leaves)')
for (const r of rows) {
  console.log(
    `${r.ns.padEnd(12)} ${String(r.en.keys).padStart(4)}   ${String(r.en.leaf).padStart(10)}  ${String(r.tr.leaf).padStart(10)}  ${String(r.ar.leaf).padStart(10)}`,
  )
}
const total = (lng) => rows.reduce((n, r) => n + r[lng].leaf, 0)
console.log(`total leaves: en ${total('en')} · tr ${total('tr')} · ar ${total('ar')}`)

if (failures) {
  console.error(`\n${failures} missing key(s).`)
  process.exit(1)
}
console.log('\nAll keys present in en, tr and ar.')
