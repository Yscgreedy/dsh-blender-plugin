#!/usr/bin/env node
// @ts-check
/**
 * scripts/gen-capability-lock.mjs — generate tests/fixtures/capability.lock.json
 * from the catalog (the single truth for the model-facing contract counts).
 *
 * Why this exists: the lock was a hand-written copy of the catalog counts. Nine
 * tests read it (catalog / guidance / skill-counts / tool-schema / surface-fit /
 * engine-surface / dsh-api-compat / server-routes / test_surface_fit_contract.py),
 * so a stale copy turned "39 family / 275 op" into two writable sources of truth.
 * The catalog is the only source; this script renders the lock from it:
 *
 *   runtime/catalog/data.ts  →  lib/runtime/catalog/data.js  →  tests/fixtures/capability.lock.json
 *
 * Source of truth: the built catalog (lib/runtime/catalog/data.js). When lib/ is
 * absent (fresh clone, before `npm run build:runtime`) the TypeScript source is
 * imported directly through Node's type stripping, so `npm run lint` stays green
 * without a build; the lock bytes are identical either way.
 *
 * Usage:
 *   node scripts/gen-capability-lock.mjs            # write (default)
 *   node scripts/gen-capability-lock.mjs --write    # write
 *   node scripts/gen-capability-lock.mjs --check    # compare with disk; exit 1 on drift
 *   node scripts/gen-capability-lock.mjs --root <dir>
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_ROOT = path.resolve(HERE, '..')
export const LOCK_FILE = 'tests/fixtures/capability.lock.json'
const CATALOG_JS = 'lib/runtime/catalog/data.js'
const CATALOG_TS = 'runtime/catalog/data.ts'

const usage = (message) => {
  console.error('gen-capability-lock: ' + message)
  process.exit(2)
}

/**
 * @param {unknown} value
 * @returns {string[]} human-readable failures (empty = valid)
 */
export function validateCatalogInput(value) {
  /** @type {string[]} */
  const failures = []
  if (!value || typeof value !== 'object') return ['catalog module must export an object']
  const mod = /** @type {Record<string, unknown>} */ (value)
  const catalog = mod.PLAN_CATALOG
  const toolMap = mod.PLAN_TOOL_MAP
  if (!Array.isArray(catalog) || catalog.length === 0)
    return ['PLAN_CATALOG must be a non-empty array']
  if (!Array.isArray(toolMap) || toolMap.length === 0)
    failures.push('PLAN_TOOL_MAP must be a non-empty array')
  /** @type {Set<string>} */
  const seen = new Set()
  for (const raw of catalog) {
    const entry = /** @type {Record<string, unknown>} */ (raw || {})
    const name = entry.f
    if (typeof name !== 'string' || !name.trim()) {
      failures.push('PLAN_CATALOG entry without a family name (f)')
      continue
    }
    if (seen.has(name)) failures.push('duplicate family: ' + name)
    seen.add(name)
    if (!Array.isArray(entry.ops) || entry.ops.some((op) => typeof op !== 'string' || !op))
      failures.push('family ' + name + ' must carry a non-empty string list of ops')
  }
  if (Array.isArray(toolMap)) {
    /** @type {Set<string>} */
    const tools = new Set()
    for (const raw of toolMap) {
      const tool = /** @type {Record<string, unknown>} */ (raw || {}).t
      if (typeof tool !== 'string' || !tool.startsWith('blender_')) {
        failures.push('PLAN_TOOL_MAP entry must name a blender_* tool')
        continue
      }
      if (tools.has(tool)) failures.push('duplicate tool: ' + tool)
      tools.add(tool)
    }
  }
  return failures
}

/**
 * @param {{ catalog: Array<Record<string, unknown>>, toolMap: Array<Record<string, unknown>> }} input
 */
export function buildCapabilityLock(input) {
  /** @type {Array<{ f: string, ops: number }>} */
  const families = input.catalog
    .map((entry) => ({ f: String(entry.f), ops: /** @type {string[]} */ (entry.ops).length }))
    // Code-unit order (not locale order) so every host renders the same file.
    .sort((a, b) => (a.f < b.f ? -1 : a.f > b.f ? 1 : 0))
  const tools = [...new Set(input.toolMap.map((entry) => String(entry.t)))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )
  return {
    families_count: families.length,
    ops_count: families.reduce((total, entry) => total + entry.ops, 0),
    tools_count: tools.length,
    tools,
    families,
  }
}

/** @param {Record<string, unknown>} lock */
export function renderCapabilityLock(lock) {
  return JSON.stringify(lock, null, 2) + '\n'
}

/**
 * Import the catalog: the built module first, the TS source as a build-free fallback.
 * @param {string} root
 */
export async function loadCatalogModule(root = DEFAULT_ROOT) {
  const built = path.join(root, CATALOG_JS)
  if (fs.existsSync(built)) {
    return { source: CATALOG_JS, module: await import(pathToFileURL(built).href) }
  }
  const source = path.join(root, CATALOG_TS)
  if (!fs.existsSync(source))
    throw new Error('no catalog module: expected ' + CATALOG_JS + ' or ' + CATALOG_TS)
  try {
    return { source: CATALOG_TS, module: await import(pathToFileURL(source).href) }
  } catch (error) {
    throw new Error(
      'cannot import ' + CATALOG_TS + ' (node type stripping unavailable?): ' + String(error),
      { cause: error },
    )
  }
}

/**
 * @param {string} root
 */
export async function generateCapabilityLock(root = DEFAULT_ROOT) {
  const loaded = await loadCatalogModule(root)
  const failures = validateCatalogInput(loaded.module)
  if (failures.length)
    throw new Error('invalid catalog (' + loaded.source + '): ' + failures.join('; '))
  const lock = buildCapabilityLock({
    catalog: /** @type {Array<Record<string, unknown>>} */ (loaded.module.PLAN_CATALOG),
    toolMap: /** @type {Array<Record<string, unknown>>} */ (loaded.module.PLAN_TOOL_MAP),
  })
  return { source: loaded.source, lock, content: renderCapabilityLock(lock) }
}

/**
 * @param {string} root
 * @param {string} expected
 */
function firstDifference(expected, actual) {
  const want = expected.split('\n')
  const have = actual.split('\n')
  const limit = Math.max(want.length, have.length)
  for (let index = 0; index < limit; index += 1) {
    if (want[index] !== have[index])
      return { line: index + 1, want: want[index], have: have[index] }
  }
  return null
}

/**
 * @param {string} root
 */
export async function checkCapabilityLock(root = DEFAULT_ROOT) {
  /** @type {string[]} */
  const failures = []
  let generated = null
  try {
    generated = await generateCapabilityLock(root)
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
  }
  if (generated) {
    const target = path.join(root, LOCK_FILE)
    let actual = null
    try {
      actual = fs.readFileSync(target, 'utf8')
    } catch {
      failures.push(LOCK_FILE + ' is missing: run node scripts/gen-capability-lock.mjs')
    }
    if (actual !== null && actual !== generated.content) {
      const diff = firstDifference(generated.content, actual)
      failures.push(
        LOCK_FILE +
          ' is stale: run node scripts/gen-capability-lock.mjs' +
          (diff
            ? ' (line ' + diff.line + ': want "' + diff.want + '", have "' + diff.have + '")'
            : ''),
      )
    }
  }
  return {
    ok: failures.length === 0,
    source: generated ? generated.source : null,
    lock: generated ? generated.lock : null,
    failures,
  }
}

/**
 * @param {string} root
 */
export async function writeCapabilityLock(root = DEFAULT_ROOT) {
  const generated = await generateCapabilityLock(root)
  const target = path.join(root, LOCK_FILE)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, generated.content, 'utf8')
  return { source: generated.source, lock: generated.lock, file: LOCK_FILE }
}

const MAIN = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (MAIN) {
  const args = process.argv.slice(2)
  let root = DEFAULT_ROOT
  let mode = 'write'
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--check') mode = 'check'
    else if (arg === '--write') mode = 'write'
    else if (arg === '--root') {
      const value = args[index + 1]
      if (!value) usage('--root needs a directory')
      root = path.resolve(/** @type {string} */ (value))
      index += 1
    } else usage('unknown argument: ' + arg)
  }
  const summary = (lock) =>
    String(lock.families_count) +
    ' families · ' +
    String(lock.ops_count) +
    ' ops · ' +
    String(lock.tools_count) +
    ' tools'
  if (mode === 'check') {
    try {
      const payload = await checkCapabilityLock(root)
      if (payload.ok) {
        console.log(
          'check-capability-lock: OK (' +
            summary(payload.lock) +
            ', from ' +
            String(payload.source) +
            ')',
        )
      } else {
        console.error('check-capability-lock: FAIL')
        for (const failure of payload.failures) console.error('- ' + failure)
        process.exit(1)
      }
    } catch (error) {
      console.error(
        'check-capability-lock: ' + (error instanceof Error ? error.message : String(error)),
      )
      process.exit(1)
    }
  } else {
    try {
      const written = await writeCapabilityLock(root)
      console.log(
        'gen-capability-lock: wrote ' +
          written.file +
          ' (' +
          summary(written.lock) +
          ', from ' +
          written.source +
          ')',
      )
    } catch (error) {
      console.error(
        'gen-capability-lock: ' + (error instanceof Error ? error.message : String(error)),
      )
      process.exit(1)
    }
  }
}
