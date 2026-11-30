#!/usr/bin/env node
// scripts/check-occt.mjs —— OCCT 精确几何后端的就绪探测（只探测，不装包、不联网）。
//
// 用法：
//   node scripts/check-occt.mjs            # 等价 --check：探测 + 结构化结果 + fix
//   node scripts/check-occt.mjs --check --json
//   node scripts/check-occt.mjs --help
//
// 口径（与 surface_* 回执一致）：没有 BRep 后端时 surface_fit / surface_offset /
// surface_blend 的回执 backend 恒为 numpy、quality 恒为 approximate；本脚本只回答
// "精确几何能不能用"。它不进 doctor 三态：可选后端没装不等于 Blender 挂了。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DOC = 'docs/OCCT后端-接入计划.md'
const FIX = 'OCCT 未接入，精确几何不可用；见 ' + DOC
const ARGV = process.argv.slice(2)
const AS_JSON = ARGV.includes('--json')
const HELP = ARGV.includes('--help') || ARGV.includes('-h')
const KNOWN = new Set(['--check', '--json', '--help', '-h'])

// 后端落点：接进去之后这里应出现的模块（现在都没有 = 未接入）。
const BACKEND_MODULES = [
  'runtime/py/geometry/surface_impl/occt_backend.py',
  'runtime/ext/occt/worker.py',
]
// 回执里出现 occt 分支 = 后端已在这条链路上。
const BACKEND_MARKERS = ['"backend": "occt"', "'backend': 'occt'"]

function surfaceSources() {
  const dir = path.join(ROOT, 'runtime', 'py', 'geometry', 'surface_impl')
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.py'))
    .map((name) => ({ file: name, text: fs.readFileSync(path.join(dir, name), 'utf8') }))
}

function skipped(id, detail) {
  return { id, ok: false, skipped: true, detail }
}

function checkConfig() {
  const modules = BACKEND_MODULES.filter((rel) => fs.existsSync(path.join(ROOT, rel)))
  const marked = surfaceSources().filter((s) => BACKEND_MARKERS.some((m) => s.text.includes(m)))
  if (modules.length || marked.length) {
    const where = modules.concat(marked.map((s) => 'surface_impl/' + s.file))
    return { id: 'config', ok: true, detail: '后端已接入：' + where.join(', ') }
  }
  return {
    id: 'config',
    ok: false,
    detail:
      '插件里没有 OCCT 后端：surface_impl 下无 occt 模块，' +
      '回执也没有 backend:"occt" 分支（surface_fit/offset/blend 只有 numpy 路径）',
  }
}

function checkBinding() {
  const python = String(process.env.DSH_OCCT_PYTHON || '').trim()
  if (!python) {
    return {
      id: 'binding',
      ok: false,
      detail: '未设置 DSH_OCCT_PYTHON；本脚本不猜解释器、不装包、不联网',
    }
  }
  if (!fs.existsSync(python)) {
    return { id: 'binding', ok: false, detail: 'DSH_OCCT_PYTHON 指向的解释器不存在：' + python }
  }
  const code =
    'import importlib.util as u;' +
    'print(",".join(m for m in ("OCP","OCC") if u.find_spec(m) is not None))'
  const r = spawnSync(python, ['-c', code], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  })
  const found = String(r.stdout || '').trim()
  if (r.status === 0 && found) return { id: 'binding', ok: true, detail: '可导入：' + found }
  const why = String(r.stderr || (r.error && r.error.message) || '').trim()
  return {
    id: 'binding',
    ok: false,
    detail: '导入失败：' + (why.slice(0, 160) || '未找到 OCP/OCC'),
  }
}

function checkWorker() {
  const found = BACKEND_MODULES.filter((rel) => fs.existsSync(path.join(ROOT, rel)))
  if (found.length) return { id: 'worker', ok: true, detail: 'worker 入口：' + found.join(', ') }
  return {
    id: 'worker',
    ok: false,
    detail: '没有 OCCT worker 入口：精确几何必须在 Blender 外的独立进程里跑（见 ' + DOC + ' §3）',
  }
}

function probe() {
  const checks = []
  const config = checkConfig()
  checks.push(config)
  if (!config.ok) {
    checks.push(skipped('binding', 'config 未就绪，跳过绑定探测'))
    checks.push(skipped('worker', 'config 未就绪，跳过 worker 探测'))
  } else {
    const binding = checkBinding()
    checks.push(binding)
    checks.push(binding.ok ? checkWorker() : skipped('worker', 'binding 未就绪，跳过 worker 探测'))
  }
  const failed = checks.find((c) => !c.ok)
  const reasons = { config: 'not_installed', binding: 'binding_missing', worker: 'worker_missing' }
  const ok = !failed
  return {
    ok,
    backend: 'occt',
    stage: failed ? failed.id : 'ready',
    reason: failed ? reasons[failed.id] : 'ready',
    exact_available: ok,
    quality_now: ok ? 'exact' : 'approximate',
    detail: ok ? 'OCCT 绑定可导入且 worker 入口存在' : failed.detail,
    checks,
    doc: DOC,
    fix: ok ? '' : FIX,
    next: ok
      ? []
      : [
          '现在继续用 numpy 近似：surface_fit/offset/blend 回执 quality=approximate',
          '要接精确后端：先按 ' +
            DOC +
            ' §0/§3 做第 0 阶段 spike（OCP 或 pythonocc-core），' +
            '再用 DSH_OCCT_PYTHON 指向带绑定的解释器复跑本脚本',
        ],
  }
}

function usage() {
  console.log('用法：node scripts/check-occt.mjs [--check] [--json] [--help]')
  console.log('  --check  只探测 OCCT 后端是否就绪（默认行为；不装包、不联网）')
  console.log('  --json   机器可读输出（stdout 只有 JSON）')
  console.log('  --help   本帮助')
  console.log('fix 提示：' + FIX)
}

const unknown = ARGV.filter((a) => !KNOWN.has(a))
if (unknown.length) {
  console.error('[check-occt] 不认识的参数：' + unknown.join(' '))
  console.error('[check-occt] 本脚本只做探测，不安装任何依赖；安装路径见 ' + DOC)
  process.exit(2)
}

if (HELP) {
  usage()
  process.exit(0)
}

const report = probe()
if (AS_JSON) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
} else {
  console.log('[check-occt] ' + (report.ok ? 'READY' : 'NOT READY'))
  console.log(
    JSON.stringify({
      ok: report.ok,
      backend: report.backend,
      stage: report.stage,
      reason: report.reason,
      quality_now: report.quality_now,
      detail: report.detail,
    }),
  )
  for (const c of report.checks) {
    const state = c.ok ? 'ok' : c.skipped ? 'skip' : 'missing'
    console.log('  - ' + c.id + ': ' + state + ' — ' + c.detail)
  }
  if (!report.ok) console.log('  fix: ' + report.fix)
}
process.exit(report.ok ? 0 : 1)
