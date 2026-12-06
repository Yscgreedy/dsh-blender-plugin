#!/usr/bin/env node
/**
 * build-client.mjs —— 客户端半边构建：`src/client/index.js`（及其相对 `require('./...')` 模块）→ `lib/client.js`。
 *
 * 为什么不引入外部打包器：契约 §0 明确**不新增 npm 依赖**（离线/受限环境装新依赖不可靠）。
 * 支持两种源形态：
 *   ① 单文件预包装（已含 `window.__ModuleLoader__.load(`）→ 原样写到产物路径；
 *   ② 模块化 CommonJS 源（`src/client/*.js`）→ 零依赖静态收集相对 `require('./...')`，
 *      按确定性顺序内联进一个 `window.__ModuleLoader__.load({id, factory})` bundle。
 *
 * 由 `scripts/build.mjs all` 在 tsc 之后调用；`scripts/build.sh` 只是
 * deprecated 的 DSH_CHECKOUT 兼容入口。也可单独跑：
 *   node scripts/build-client.mjs                     # 写 lib/client.js
 *   node scripts/build-client.mjs --src X --out Y       # 换源/换产物（离线验证用）
 *   node scripts/build-client.mjs --out /tmp/c.js       # 写别处（离线验证用）
 *   node scripts/build-client.mjs --check             # 只校验产物是否最新（不写）
 *
 * 退出码：0 = 成功（或 `--check` 判定最新）；1 = 源缺失 / 环依赖 / 非法依赖 / 产物过期 / 写失败。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const DEFAULT_SRC = path.join(ROOT, 'src', 'client', 'index.js')
const DEFAULT_OUT = path.join(ROOT, 'lib', 'client.js')

const argv = process.argv.slice(2)
function flagValue(name) {
  const i = argv.indexOf(name)
  if (i < 0) return null
  const v = argv[i + 1]
  if (v === undefined || v.startsWith('--')) {
    console.error('build-client: ' + name + ' 需要一个路径参数')
    process.exit(1)
  }
  return v
}
const CHECK_ONLY = argv.includes('--check')
const srcArg = flagValue('--src')
const outArg = flagValue('--out')
const SRC = srcArg ? path.resolve(process.cwd(), srcArg) : DEFAULT_SRC
const OUT = outArg ? path.resolve(process.cwd(), outArg) : DEFAULT_OUT

const MAP_COMMENT_RE = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\n]*$/gm
const ESM_RE = /^\s*(?:import|export)\s/m
const REQUIRE_RE = /(?:^|[^\w$.])require\(\s*['"]([^'"]+)['"]\s*\)/g
const ALLOWED_HOST_MODULES = new Set(['react'])

function stripMapComments(text) {
  return text.replace(MAP_COMMENT_RE, '').replace(/\n{3,}$/, '\n')
}

function stripCommentsForScan(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
}

function toPosix(p) {
  return p.split(path.sep).join('/')
}

function resolveClientModule(fromFile, spec, baseDir) {
  const raw = path.resolve(path.dirname(fromFile), spec)
  const candidates = [raw, raw + '.js']
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      const rel = path.relative(baseDir, cand)
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        console.error(
          'build-client: 越界模块引用：' +
            spec +
            '（来自 ' +
            toPosix(path.relative(ROOT, fromFile)) +
            '）',
        )
        process.exit(1)
      }
      return cand
    }
  }
  console.error(
    'build-client: 找不到模块 ' + spec + '（来自 ' + toPosix(path.relative(ROOT, fromFile)) + '）',
  )
  process.exit(1)
}

function collectModules(entryFile) {
  const baseDir = path.dirname(entryFile)
  const modules = new Map() // key -> clean source
  const visiting = new Set()
  const visited = new Set()
  const stack = []

  function visit(file) {
    const abs = path.resolve(file)
    if (visited.has(abs)) return
    const key = './' + toPosix(path.relative(baseDir, abs))
    if (visiting.has(abs)) {
      const idx = stack.indexOf(key)
      console.error(
        'build-client: 检测到模块循环依赖：' + stack.slice(idx).concat(key).join(' -> '),
      )
      process.exit(1)
    }
    visiting.add(abs)
    stack.push(key)

    const raw = fs.readFileSync(abs, 'utf8')
    if (ESM_RE.test(raw)) {
      console.error('build-client: 客户端模块禁止使用 ESM import/export 语法：' + key)
      process.exit(1)
    }

    const scanned = stripCommentsForScan(raw)
    REQUIRE_RE.lastIndex = 0
    let match
    while ((match = REQUIRE_RE.exec(scanned)) !== null) {
      const spec = match[1]
      if (spec.startsWith('./') || spec.startsWith('../')) {
        visit(resolveClientModule(abs, spec, baseDir))
      } else if (!ALLOWED_HOST_MODULES.has(spec)) {
        console.error('build-client: 不允许的外部模块引用 "' + spec + '"（来自 ' + key + '）')
        process.exit(1)
      }
    }

    stack.pop()
    visiting.delete(abs)
    visited.add(abs)
    modules.set(key, stripMapComments(raw))
  }

  visit(entryFile)
  return modules
}

function bundleModules(modules, entryKey) {
  const keys = [...modules.keys()].sort((a, b) => {
    if (a === entryKey) return 1
    if (b === entryKey) return -1
    return a < b ? -1 : a > b ? 1 : 0
  })

  const entries = keys.map((key) => {
    const indented = modules
      .get(key)
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => (line ? '        ' + line : ''))
      .join('\n')
    return (
      '      ' +
      JSON.stringify(key) +
      ': function (require, module, exports) {\n' +
      indented +
      (indented.endsWith('\n') ? '' : '\n') +
      '      }'
    )
  })

  return [
    '// AUTO-GENERATED BUNDLE by scripts/build-client.mjs from src/client/ — DO NOT HAND-EDIT.',
    'window.__ModuleLoader__.load({',
    "  id: 'dsh-blender-plugin',",
    '  factory: (hostRequire) => {',
    '    var __modules = {',
    entries.join(',\n'),
    '    }',
    '    var __cache = {}',
    '    function __dirOf(key) {',
    "      var i = key.lastIndexOf('/')",
    "      return i > 0 ? key.slice(0, i) : '.'",
    '    }',
    '    function __resolve(fromDir, spec) {',
    "      var parts = (fromDir === '.' ? [] : fromDir.slice(2).split('/')).concat(spec.split('/'))",
    '      var stack = []',
    '      for (var i = 0; i < parts.length; i++) {',
    '        var p = parts[i]',
    "        if (!p || p === '.') continue",
    "        if (p === '..') stack.pop()",
    '        else stack.push(p)',
    '      }',
    "      var norm = './' + stack.join('/')",
    "      return __modules[norm] ? norm : norm + '.js'",
    '    }',
    '    function __require(fromDir, id) {',
    "      if (id.charAt(0) !== '.') return hostRequire(id)",
    '      var key = __resolve(fromDir, id)',
    "      if (!__modules[key]) throw new Error('dsh-blender-plugin client missing module: ' + key)",
    '      if (__cache[key]) return __cache[key].exports',
    '      var mod = (__cache[key] = { exports: {} })',
    '      __modules[key](',
    '        function (sub) {',
    '          return __require(__dirOf(key), sub)',
    '        },',
    '        mod,',
    '        mod.exports,',
    '      )',
    '      return mod.exports',
    '    }',
    '    var entry = __require(".", ' + JSON.stringify(entryKey) + ')',
    '    var out = {}',
    "    Object.defineProperty(out, Symbol.toStringTag, { value: 'Module' })",
    '    Object.assign(out, entry)',
    '    return out',
    '  },',
    '})',
    '',
  ].join('\n')
}

// ── 读源 ────────────────────────────────────────────────────────────────────
if (!fs.existsSync(SRC)) {
  console.error('build-client: 源文件不存在：' + path.relative(ROOT, SRC))
  console.error('  客户端半边应位于 src/client/index.js（契约 §2.2）。')
  process.exit(1)
}
const rawEntry = fs.readFileSync(SRC, 'utf8')
let code
let removedMapRefs = 0
let moduleCount = 1

if (rawEntry.includes('window.__ModuleLoader__.load(')) {
  removedMapRefs = (rawEntry.match(MAP_COMMENT_RE) || []).length
  code = stripMapComments(rawEntry)
} else {
  const modules = collectModules(SRC)
  moduleCount = modules.size
  code = bundleModules(modules, './' + path.basename(SRC))
}

// 只有当同名 `.map` 真实存在时才重新挂上引用（本仓库目前不产出 map，故通常不带）。
const mapPath = OUT + '.map'
let mapRef = null
if (fs.existsSync(mapPath)) {
  mapRef = path.basename(mapPath)
  if (!code.endsWith('\n')) code += '\n'
  code += '\n//# sourceMappingURL=' + mapRef + '\n'
}

const sha = crypto.createHash('sha256').update(code, 'utf8').digest('hex')
const bytes = Buffer.byteLength(code, 'utf8')
const rel = path.relative(ROOT, OUT) || OUT
const relSrc = path.relative(ROOT, SRC) || SRC

// ── --check：只比对产物是否最新 ─────────────────────────────────────────────
if (CHECK_ONLY) {
  if (!fs.existsSync(OUT)) {
    console.error('build-client --check: 产物不存在 → ' + rel)
    console.error('  修法：node scripts/build-client.mjs')
    process.exit(1)
  }
  const cur = fs.readFileSync(OUT, 'utf8')
  if (cur !== code) {
    console.error('build-client --check: 产物已过期 → ' + rel)
    console.error(
      '  期望 sha256 ' +
        sha.slice(0, 12) +
        ' / ' +
        bytes +
        ' B，实际 ' +
        crypto.createHash('sha256').update(cur, 'utf8').digest('hex').slice(0, 12) +
        ' / ' +
        Buffer.byteLength(cur, 'utf8') +
        ' B',
    )
    console.error('  修法：node scripts/build-client.mjs')
    process.exit(1)
  }
  console.log(
    'build-client --check: 最新 ✅  ' +
      rel +
      '  sha256 ' +
      sha.slice(0, 12) +
      ' / ' +
      bytes +
      ' B' +
      (moduleCount > 1 ? ' (' + moduleCount + ' modules)' : ''),
  )
  process.exit(0)
}

// ── 写产物 ──────────────────────────────────────────────────────────────────
try {
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, code, 'utf8')
} catch (e) {
  console.error('build-client: 写产物失败：' + (e && e.message ? e.message : String(e)))
  process.exit(1)
}

console.log(
  'build-client: ' +
    relSrc +
    ' → ' +
    rel +
    (moduleCount > 1 ? ' (' + moduleCount + ' modules)' : ''),
)
console.log('  · ' + bytes + ' B  sha256 ' + sha.slice(0, 12))
if (removedMapRefs > 0) console.log('  · 摘掉 ' + removedMapRefs + ' 处悬空 sourceMappingURL 引用')
console.log('  · sourceMappingURL：' + (mapRef ? mapRef : '（无 .map，未挂引用）'))
