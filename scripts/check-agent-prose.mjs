#!/usr/bin/env node
// Enforce agent-facing prose invariants so AGENTS.md, llms.txt, skills/**, and the active
// user docs cannot drift from capability.lock.json, gateway.json, or runtime boundaries.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// DSH_PROSE_ROOT exists only so the gate can be pointed at a fixture tree in tests.
const ROOT = path.resolve(process.env.DSH_PROSE_ROOT || path.join(HERE, '..'))
const failures = []

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

function walkFiles(dir, ext) {
  const out = []
  const full = path.join(ROOT, dir)
  if (!existsSync(full)) return out
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name).split(path.sep).join('/')
    if (entry.isDirectory()) out.push(...walkFiles(rel, ext))
    else if (entry.name.endsWith(ext)) out.push(rel)
  }
  return out
}

const lock = JSON.parse(read('tests/fixtures/capability.lock.json'))
const gateway = JSON.parse(read('config/gateway.json'))
const pkg = JSON.parse(read('package.json'))

const skillFiles = walkFiles('skills', '.md').filter((f) => f.endsWith('/SKILL.md'))
/**
 * 活跃的用户/运维文档：它们被用户和 AI 当事实源读，必须跟工具面同步。
 * 历史记录（CHANGELOG / MIGRATIONS / docs/archive/** / docs/examples/** /
 * 「发布后跟跟-3.x」/ 「接口契约增补」）**故意不在此列** —— 那里的旧工具名是历史事实。
 */
const ACTIVE_USER_DOCS = [
  'README.md',
  'docs/zh/README.md',
  'docs/architecture.md',
  'docs/AI-安装提示词.md',
  'docs/操作教程.md',
  'docs/配置参考.md',
  'docs/部署SOP.md',
  'docs/给第三方的安装清单.md',
  'extension/README.md',
  'extension/README.zh.md',
  'skills/blender-modeling/README.md',
  'skills/blender-modeling/NOTICE.md',
]
const agentFiles = ['AGENTS.md', 'llms.txt', ...skillFiles]
const retiredToolFiles = [...agentFiles, ...ACTIVE_USER_DOCS]

for (const rel of retiredToolFiles) {
  if (!existsSync(path.join(ROOT, rel))) continue
  const text = read(rel)
  if (/\bblender_run\b/.test(text)) {
    failures.push(`${rel}: retired tool 'blender_run' found -> replace with 'blender_job'`)
  }
  if (/action\s*=\s*["']?txn\b/.test(text)) {
    failures.push(`${rel}: retired 'action="txn"' found -> replace with 'blender_tx'`)
  }
  if (/\bblender_rt_pick\b/.test(text)) {
    failures.push(`${rel}: retired tool 'blender_rt_pick' found -> remove reference`)
  }
  if (/\bsend_(?:selection|collection)_to_dsh\b/.test(text)) {
    failures.push(
      `${rel}: retired selection-push command found -> use read-only get_selection/get_collections`,
    )
  }
  if (/\/host\/selection\b/.test(text)) {
    failures.push(`${rel}: retired '/host/selection*' route found -> remove reference`)
  }
}

if (/\bblender_run\b/.test(pkg.description || '')) {
  failures.push("package.json: description references retired 'blender_run' -> use 'blender_job'")
}

for (const rel of [
  'AGENTS.md',
  'llms.txt',
  'skills/blender-modeling/SKILL.md',
  ...ACTIVE_USER_DOCS,
]) {
  if (!existsSync(path.join(ROOT, rel))) continue
  const text = read(rel)
  for (const m of text.matchAll(
    /(\d+)\s*(?:个\s*)?(?:模型)?工具|\b(\d+)\s+(?:model\s+)?tools\b/gi,
  )) {
    const n = Number(m[1] || m[2])
    if (n !== lock.tools_count && n >= 5 && n <= 15) {
      failures.push(`${rel}: stale tool count '${m[0]}' (expected ${lock.tools_count})`)
    }
  }
  // op 计数只在 agent 面查：用户文档里会出现「283 个 op」以外的量（帧数、ms、预算）
  if (!ACTIVE_USER_DOCS.includes(rel)) {
    for (const m of text.matchAll(/\b(\d+)\s*(?:个\s*)?ops?\b/gi)) {
      const n = Number(m[1])
      if (n !== lock.ops_count && n >= 200 && n <= 400) {
        failures.push(`${rel}: stale op count '${m[0]}' (expected ${lock.ops_count})`)
      }
    }
  }
}

const agentsText = read('AGENTS.md')
const agentsLines = agentsText.split(/\r?\n/).length
const agentsBytes = Buffer.byteLength(agentsText, 'utf8')
if (agentsLines > 60) {
  failures.push(`AGENTS.md: ${agentsLines} lines exceeds 60-line pruned budget`)
}
if (agentsBytes > 3000) {
  failures.push(`AGENTS.md: ${agentsBytes} bytes exceeds 3000-byte pruned budget`)
}

for (const rel of walkFiles('runtime/http/routes', '.ts')) {
  const text = read(rel)
  if (/from\s+['"][^'"]*write-skip(?:\.js)?['"]/.test(text)) {
    failures.push(
      `${rel}: route imports write-skip directly -> call writeGate(path, payload) from runtime/http/write-gate.ts`,
    )
  }
}

if (existsSync(path.join(ROOT, 'runtime/http/lease.ts'))) {
  const leaseText = read('runtime/http/lease.ts')
  if (/from\s+['"][^'"]*write-skip(?:\.js)?['"]/.test(leaseText)) {
    failures.push('runtime/http/lease.ts: must not import write-skip')
  }
}

for (const forbidden of ['CLAUDE.md', '.cursorrules']) {
  if (existsSync(path.join(ROOT, forbidden))) {
    failures.push(`${forbidden}: forbidden duplicate rule file -> keep rules in AGENTS.md`)
  }
}

if (failures.length > 0) {
  console.error(`check-agent-prose: FAIL (${failures.length} violations)`)
  for (const f of failures) console.error('  - ' + f)
  process.exit(1)
}

console.log(
  `check-agent-prose: PASS (${agentFiles.length} agent files + ${ACTIVE_USER_DOCS.length} user docs, AGENTS.md=${agentsBytes} B, lock=${lock.tools_count} tools/${lock.ops_count} ops, protocol=${gateway.addon.protocol})`,
)
