#!/usr/bin/env node
/**
 * scripts/trace-summary.mjs — Offline aggregator for DSH_BLENDER_TRACE JSONL files (Issue #58).
 *
 * Usage:
 *   node scripts/trace-summary.mjs <file-or-dir> [more...] [--json] [--top 15]
 *                                  [--long-lines 60] [--long-chars 2500]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HUMAN_CONFLICT_CODES = new Set([
  'human_modified',
  'human_paused',
  'human_busy',
  'human_edit_mode',
  'human_locked',
])

export function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function bump(map, key, delta = 1) {
  if (!key) return
  map.set(key, (map.get(key) || 0) + delta)
}

function topEntries(map, limit) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }))
}

function numericStats(values) {
  if (!values.length) return { count: 0, p50: null, p90: null, max: null, total: 0 }
  let total = 0
  let max = values[0]
  for (const v of values) {
    total += v
    if (v > max) max = v
  }
  return {
    count: values.length,
    p50: percentile(values, 50),
    p90: percentile(values, 90),
    max,
    total,
  }
}

export function collectTraceFiles(inputs) {
  const files = []
  function walkDir(dir) {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (entry.name === 'blobs') continue
        walkDir(path.join(dir, entry.name))
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push(path.join(dir, entry.name))
      }
    }
  }
  for (const input of inputs) {
    if (!fs.existsSync(input)) continue
    const st = fs.statSync(input)
    if (st.isDirectory()) walkDir(input)
    else if (st.isFile()) files.push(input)
  }
  return files
}

export function parseJsonlText(text) {
  const records = []
  let malformed = 0
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line)
      if (obj && typeof obj === 'object') records.push(obj)
      else malformed += 1
    } catch {
      malformed += 1
    }
  }
  return { records, malformed }
}

function classifyLang(rec) {
  if (rec.lang === 'js' || rec.lang === 'recipe' || rec.lang === 'py') return rec.lang
  if (rec.tool === 'blender_py') return rec.op === 'digest' ? null : 'py'
  if (rec.tool === 'blender_job' && (rec.op === 'exec' || rec.target === 'headless')) {
    return typeof rec.code_chars === 'number' ? 'py' : null
  }
  return null
}

function createAccumulators() {
  return {
    sessions: new Set(),
    workspaces: new Set(),
    rootSessions: new Set(),
    tools: new Map(),
    ops: new Map(),
    irOps: new Map(),
    errors: new Map(),
    aliasHits: new Map(),
    langCounts: { js: 0, recipe: 0, py: 0 },
    latencyMs: [],
    waitMs: [],
    execMs: [],
    reqBytes: [],
    respBytes: [],
    bpyChars: [],
    bpyLines: [],
    irChars: [],
    irLines: [],
    longBpy: [],
    okCount: 0,
    failCount: 0,
    degradedCount: 0,
    humanConflicts: 0,
    scopeViolations: 0,
    eventCounts: { call: 0, jobTransition: 0, event: 0 },
  }
}

function ingestRecord(acc, rec, longLines, longChars) {
  if (rec.session) acc.sessions.add(String(rec.session))
  if (rec.workspace) acc.workspaces.add(String(rec.workspace))
  if (rec.root_session || rec.session) acc.rootSessions.add(String(rec.root_session || rec.session))
  if (rec.kind === 'job_transition') acc.eventCounts.jobTransition += 1
  else if (rec.kind === 'event') acc.eventCounts.event += 1
  else acc.eventCounts.call += 1
  if (rec.tool || rec.route) bump(acc.tools, rec.tool || rec.route || 'unknown')
  if (rec.op) bump(acc.ops, `${rec.tool || 'unknown'}:${rec.op}`)
  if (Array.isArray(rec.ir_ops)) {
    for (const op of rec.ir_ops) bump(acc.irOps, String(op))
  }
  if (rec.ok === false) acc.failCount += 1
  else acc.okCount += 1
  if (rec.verdict === 'degraded') acc.degradedCount += 1
  if (typeof rec.ms === 'number' && Number.isFinite(rec.ms)) acc.latencyMs.push(rec.ms)
  if (typeof rec.wait_ms === 'number' && Number.isFinite(rec.wait_ms)) acc.waitMs.push(rec.wait_ms)
  if (typeof rec.exec_ms === 'number' && Number.isFinite(rec.exec_ms)) acc.execMs.push(rec.exec_ms)
  if (typeof rec.req_bytes === 'number') acc.reqBytes.push(rec.req_bytes)
  if (typeof rec.resp_bytes === 'number') acc.respBytes.push(rec.resp_bytes)
  if (typeof rec.error_code === 'string' && rec.error_code) {
    bump(acc.errors, rec.error_code)
    if (HUMAN_CONFLICT_CODES.has(rec.error_code)) acc.humanConflicts += 1
    if (rec.error_code === 'scope_violation') acc.scopeViolations += 1
  }
  if (Array.isArray(rec.alias_or_typo_hits)) {
    for (const hit of rec.alias_or_typo_hits) bump(acc.aliasHits, String(hit))
  }
  const lang = classifyLang(rec)
  if (lang) acc.langCounts[lang] += 1
  if (lang === 'py' && typeof rec.code_chars === 'number') {
    acc.bpyChars.push(rec.code_chars)
    if (typeof rec.code_lines === 'number') acc.bpyLines.push(rec.code_lines)
    if ((rec.code_lines || 0) > longLines || rec.code_chars > longChars) {
      acc.longBpy.push({
        ts: rec.ts || null,
        session: rec.session || null,
        tool: rec.tool || null,
        op: rec.op || null,
        target: rec.target || null,
        code_lines: rec.code_lines ?? 0,
        code_chars: rec.code_chars,
        ms: rec.ms ?? null,
        ok: rec.ok !== false,
      })
    }
  } else if ((lang === 'js' || lang === 'recipe') && typeof rec.code_chars === 'number') {
    acc.irChars.push(rec.code_chars)
    if (typeof rec.code_lines === 'number') acc.irLines.push(rec.code_lines)
  }
}

export function summarizeTraceRecords(records, opts = {}) {
  const top = opts.top ?? 15
  const longLines = opts.longLines ?? 60
  const longChars = opts.longChars ?? 2500
  const acc = createAccumulators()
  for (const rec of records) ingestRecord(acc, rec, longLines, longChars)
  const totalCode = acc.langCounts.js + acc.langCounts.recipe + acc.langCounts.py
  const ratio = (n) => (totalCode > 0 ? Number(((n / totalCode) * 100).toFixed(1)) : 0)
  acc.longBpy.sort((a, b) => b.code_chars - a.code_chars || b.code_lines - a.code_lines)
  return {
    totalCalls: records.length,
    sessions: acc.sessions.size,
    workspaces: acc.workspaces.size,
    rootSessions: acc.rootSessions.size,
    eventCounts: acc.eventCounts,
    ok: acc.okCount,
    fail: acc.failCount,
    degraded: acc.degradedCount,
    latencyMs: { p50: percentile(acc.latencyMs, 50), p95: percentile(acc.latencyMs, 95) },
    waitMs: { p50: percentile(acc.waitMs, 50), p95: percentile(acc.waitMs, 95) },
    execMs: { p50: percentile(acc.execMs, 50), p95: percentile(acc.execMs, 95) },
    topTools: topEntries(acc.tools, top),
    topOps: topEntries(acc.ops, top),
    topIrOps: topEntries(acc.irOps, top),
    escapeHatch: {
      totalCodeCalls: totalCode,
      js: acc.langCounts.js,
      recipe: acc.langCounts.recipe,
      py: acc.langCounts.py,
      jsPct: ratio(acc.langCounts.js),
      recipePct: ratio(acc.langCounts.recipe),
      pyPct: ratio(acc.langCounts.py),
    },
    topErrors: topEntries(acc.errors, top),
    topAliasOrTypoHits: topEntries(acc.aliasHits, top),
    safetyEvents: { humanConflicts: acc.humanConflicts, scopeViolations: acc.scopeViolations },
    codeLength: {
      bpy: { chars: numericStats(acc.bpyChars), lines: numericStats(acc.bpyLines) },
      jsOrRecipe: { chars: numericStats(acc.irChars), lines: numericStats(acc.irLines) },
    },
    payloadBytes: { req: numericStats(acc.reqBytes), resp: numericStats(acc.respBytes) },
    longBpyHotspots: acc.longBpy.slice(0, top),
    thresholds: { longLines, longChars },
  }
}

function fmtList(title, items) {
  if (!items.length) return `${title}: (none)`
  return `${title}:\n` + items.map((x) => `  - ${x.key}: ${x.count}`).join('\n')
}

export function formatTraceSummary(summary) {
  const lines = [
    `=== DSH Blender Trace Summary ===`,
    `Calls: ${summary.totalCalls} (sessions: ${summary.sessions}, rootSessions: ${summary.rootSessions ?? '-'}, workspaces: ${summary.workspaces ?? '-'}, ok: ${summary.ok}, fail: ${summary.fail}, degraded: ${summary.degraded})`,
    // #88: wait/exec 也要给 p95 —— 30s 的握手等待在 p50 上是 0，只看 p50 会误判成“没落值”。
    `Latency (ms): p50=${summary.latencyMs.p50 ?? '-'}, p95=${summary.latencyMs.p95 ?? '-'} (wait p50=${summary.waitMs?.p50 ?? '-'} / p95=${summary.waitMs?.p95 ?? '-'}, exec p50=${summary.execMs?.p50 ?? '-'} / p95=${summary.execMs?.p95 ?? '-'})`,
    `Code languages (n=${summary.escapeHatch.totalCodeCalls}): js=${summary.escapeHatch.js} (${summary.escapeHatch.jsPct}%), recipe=${summary.escapeHatch.recipe} (${summary.escapeHatch.recipePct}%), py=${summary.escapeHatch.py} (${summary.escapeHatch.pyPct}%)`,
    `Safety events: humanConflicts=${summary.safetyEvents.humanConflicts}, scopeViolations=${summary.safetyEvents.scopeViolations}`,
    `bpy code length (n=${summary.codeLength.bpy.chars.count}): chars p50=${summary.codeLength.bpy.chars.p50 ?? '-'} / p90=${summary.codeLength.bpy.chars.p90 ?? '-'}, lines p50=${summary.codeLength.bpy.lines.p50 ?? '-'} / p90=${summary.codeLength.bpy.lines.p90 ?? '-'}`,
    `js/recipe length (n=${summary.codeLength.jsOrRecipe.chars.count}): chars p50=${summary.codeLength.jsOrRecipe.chars.p50 ?? '-'} / p90=${summary.codeLength.jsOrRecipe.chars.p90 ?? '-'}, lines p50=${summary.codeLength.jsOrRecipe.lines.p50 ?? '-'} / p90=${summary.codeLength.jsOrRecipe.lines.p90 ?? '-'}`,
    `Payload bytes: req p50=${summary.payloadBytes.req.p50 ?? '-'} / p90=${summary.payloadBytes.req.p90 ?? '-'} (total ${summary.payloadBytes.req.total}), resp p50=${summary.payloadBytes.resp.p50 ?? '-'} / p90=${summary.payloadBytes.resp.p90 ?? '-'} (total ${summary.payloadBytes.resp.total})`,
    fmtList('Top tools', summary.topTools),
    fmtList('Top ops', summary.topOps),
    fmtList('Top IR ops / primitives', summary.topIrOps),
    fmtList('Top error codes', summary.topErrors),
    fmtList('Top alias / did_you_mean hits', summary.topAliasOrTypoHits),
  ]
  const th = summary.thresholds
  if (summary.longBpyHotspots.length) {
    lines.push(`Long bpy hotspots (>${th.longLines} lines or >${th.longChars} chars):`)
    for (const h of summary.longBpyHotspots) {
      lines.push(
        `  - ${h.ts || '?'} [${h.session || '?'}] ${h.tool}${h.op ? ':' + h.op : ''} (${h.target || '?'}) — ${h.code_lines} lines / ${h.code_chars} chars / ${h.ms ?? '?'}ms / ok=${h.ok}`,
      )
    }
  } else {
    lines.push(`Long bpy hotspots (>${th.longLines} lines or >${th.longChars} chars): (none)`)
  }
  return lines.join('\n')
}

function parseCliArgs(argv) {
  const inputs = []
  let asJson = false
  let top = 15
  let longLines = 60
  let longChars = 2500
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') asJson = true
    else if (arg === '--top' && argv[i + 1]) top = Number(argv[++i]) || 15
    else if (arg === '--long-lines' && argv[i + 1]) longLines = Number(argv[++i]) || 60
    else if (arg === '--long-chars' && argv[i + 1]) longChars = Number(argv[++i]) || 2500
    else if (!arg.startsWith('-')) inputs.push(arg)
  }
  return { inputs, asJson, top, longLines, longChars }
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (!opts.inputs.length) {
    console.error(
      'Usage: node scripts/trace-summary.mjs <trace.jsonl|trace-dir> [...] [--json] [--top 15] [--long-lines 60] [--long-chars 2500]',
    )
    process.exit(1)
  }
  const files = collectTraceFiles(opts.inputs)
  const records = []
  let malformed = 0
  for (const file of files) {
    const parsed = parseJsonlText(fs.readFileSync(file, 'utf8'))
    records.push(...parsed.records)
    malformed += parsed.malformed
  }
  const summary = {
    ...summarizeTraceRecords(records, opts),
    files: files.length,
    malformedLines: malformed,
  }
  if (opts.asJson) console.log(JSON.stringify(summary, null, 2))
  else console.log(formatTraceSummary(summary))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
