#!/usr/bin/env node
// @ts-check
/**
 * scripts/check-client-budget.mjs —— 客户端模块的单文件行预算门。
 *
 * `src/client/**\/*.js` 是浏览器 bundle 的模块化源码（由 scripts/build-client.mjs
 * 零依赖组装进 `lib/client.js`），不在 scripts/check-structure.mjs 的 `.ts` 扫描范围内。
 * 本门与结构门保持同一条单文件预算：**每个客户端模块 ≤ 600 行**，防止任何模块再次膨胀。
 *
 * 用法：
 *   node scripts/check-client-budget.mjs
 *     → PASS：打印文件数、最大文件与上限，退出码 0
 *   DSH_CLIENT_LINE_CEILING=10 node scripts/check-client-budget.mjs
 *     → 超限：列出超标文件/实际值/上限，退出码 1（测试用它断言超限会红）
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const CLIENT_DIR = path.join(ROOT, 'src', 'client')
const CLIENT_FILE_LINE_BUDGET = 600

function die(message, code) {
  console.error(message)
  process.exit(code)
}

function walkClientJs(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkClientJs(full, out)
    else if (entry.name.endsWith('.js')) out.push(full)
  }
}

if (!fs.existsSync(CLIENT_DIR)) {
  die('check-client-budget: 找不到 src/client/（cwd=' + ROOT + '）', 2)
}

let ceiling = CLIENT_FILE_LINE_BUDGET
const override = process.env.DSH_CLIENT_LINE_CEILING
if (override !== undefined && override !== '') {
  const parsed = Number(override)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    die('check-client-budget: DSH_CLIENT_LINE_CEILING 必须是正整数，收到 ' + override, 2)
  }
  ceiling = parsed
}

/** @type {string[]} */
const files = []
walkClientJs(CLIENT_DIR, files)
files.sort()

if (!files.length) {
  die('check-client-budget: src/client/ 下没有 .js 模块', 2)
}

const stats = files.map((file) => {
  const rel = path.relative(ROOT, file).split(path.sep).join('/')
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).length
  return { rel, lines }
})

const violations = stats.filter((s) => s.lines > ceiling)
if (violations.length) {
  const detail = violations
    .map(
      (v) =>
        '  - ' +
        v.rel +
        ' ' +
        v.lines +
        '/' +
        ceiling +
        ' 行（超出 ' +
        (v.lines - ceiling) +
        ' 行）',
    )
    .join('\n')
  die(
    'check-client-budget: FAIL — 以下客户端模块超出单文件 ' +
      ceiling +
      ' 行预算：\n' +
      detail +
      '\n  请继续拆小模块，或检查 DSH_CLIENT_LINE_CEILING。',
    1,
  )
}

const max = stats.reduce((a, b) => (b.lines > a.lines ? b : a), stats[0])
console.log(
  'check-client-budget: PASS — src/client/ ' +
    stats.length +
    ' 文件，最大 ' +
    max.rel +
    ' ' +
    max.lines +
    '/' +
    ceiling +
    ' 行（每文件 ≤ ' +
    ceiling +
    '）',
)
