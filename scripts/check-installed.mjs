#!/usr/bin/env node
/**
 * scripts/check-installed.mjs —— 判定「装进 DSH profile 的那份插件」和「本仓库」是不是同一份代码。
 *
 * 判定方法（不看版本号，看内容）：
 *   1) 读安装目录里的 .dsh-install-manifest.json（没有就遍历目录），得到安装文件清单；
 *   2) 对每个安装文件算 git blob sha1（sha1("blob <len>\\0" + 内容)）；
 *   3) 从 HEAD 往回逐个提交跑 git ls-tree，统计有多少文件与该提交完全一致，
 *      命中率最高的提交就是安装包的来源快照；
 *   4) 再和**工作树**逐文件比 sha256，给出「相同 / 不同 / 仓库多出」三个数；
 *   5) 顺带对比 capability.lock 的 tools / families / ops 计数。
 *
 * 用法：
 *   node scripts/check-installed.mjs                       # 自动找 profile 里的安装目录
 *   node scripts/check-installed.mjs --verbose             # 列出所有不同的文件
 *   node scripts/check-installed.mjs --json                # 机器可读
 *   node scripts/check-installed.mjs --installed <dir> --repo <dir> --depth 120
 *
 * 退出码：0 = 安装与仓库一致；1 = 不一致；2 = 找不到安装目录/仓库。
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const argv = process.argv.slice(2)
const argOf = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const has = (name) => argv.includes(name)

if (has('--help') || has('-h')) {
  console.log(
    'node scripts/check-installed.mjs [--installed DIR] [--repo DIR] [--depth N] [--verbose] [--json]',
  )
  process.exit(0)
}

const git = (root, args) =>
  execFileSync('git', args, { cwd: root, maxBuffer: 1 << 28 }).toString('utf8')

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

/** 安装文件的 git blob sha1 —— 与 git ls-tree 里的对象 id 可直接比较。 */
const blobSha = (file) => {
  const buf = fs.readFileSync(file)
  const head = Buffer.from('blob ' + buf.length + '\0')
  return crypto
    .createHash('sha1')
    .update(Buffer.concat([head, buf]))
    .digest('hex')
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

const walk = (dir, base = '', out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', '__pycache__', '.venv'].includes(entry.name)) continue
    if (entry.name === 'ext' && base === 'runtime') continue
    const rel = base ? base + '/' + entry.name : entry.name
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, rel, out)
    else out.push(rel)
  }
  return out
}

/** 默认安装目录：~/.dsh/profiles/<profile>/node_modules/dsh-blender-plugin，取最新的一份。 */
const findInstalled = () => {
  const explicit = argOf('--installed')
  if (explicit) return path.resolve(explicit)
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profiles = path.join(home, 'profiles')
  if (!fs.existsSync(profiles)) return undefined
  const found = fs
    .readdirSync(profiles)
    .map((name) => path.join(profiles, name, 'node_modules', 'dsh-blender-plugin'))
    .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  return found[0]
}

const repoRoot = (() => {
  const explicit = argOf('--repo')
  const base = explicit ? path.resolve(explicit) : process.cwd()
  try {
    return git(base, ['rev-parse', '--show-toplevel']).trim()
  } catch {
    return undefined
  }
})()

const installed = findInstalled()
if (!repoRoot || !installed) {
  console.error(
    repoRoot ? '找不到安装目录（用 --installed 指定）' : '不在 git 仓库里（用 --repo 指定）',
  )
  process.exit(2)
}

const line = (label, value) => console.log(label.padEnd(10) + value)

// 安装位置本身就是仓库（junction / symlink / 同一路径）→ 不用逐文件比，直接判同
const realOr = (dir) => {
  try {
    return fs.realpathSync(dir)
  } catch {
    return path.resolve(dir)
  }
}
const linkedTo = realOr(installed) === realOr(repoRoot) ? realOr(repoRoot) : null
if (linkedTo) {
  const headHash = git(repoRoot, ['rev-parse', '--short', 'HEAD']).trim()
  const headDate = git(repoRoot, ['log', '-1', '--format=%ad', '--date=iso', 'HEAD']).trim()
  const version = (readJson(path.join(repoRoot, 'package.json')) || {}).version
  const kind = fs.lstatSync(installed).isSymbolicLink() ? 'symlink' : 'junction'
  if (has('--json')) {
    console.log(
      JSON.stringify(
        {
          repo: repoRoot,
          installed,
          linkedTo,
          linkKind: kind,
          installedVersion: version,
          repoVersion: version,
          head: { hash: headHash, date: headDate },
          identical: true,
        },
        null,
        2,
      ),
    )
  } else {
    line('仓库', repoRoot)
    line('安装位置', installed + '  →  ' + kind + ' → ' + linkedTo)
    line('安装版本', version)
    line('仓库版本', version)
    line('仓库 HEAD', headHash + '  ' + headDate)
    line('结论', '相同：安装位置就是本仓库（链接），改完 build + reload 即生效')
  }
  process.exit(0)
}

const manifest = readJson(path.join(installed, '.dsh-install-manifest.json'))
const installedPkg = readJson(path.join(installed, 'package.json')) || {}
const repoPkg = readJson(path.join(repoRoot, 'package.json')) || {}
const rels = manifest?.files ? Object.keys(manifest.files) : walk(installed)

// 安装文件的 git blob id，异常（读不到）的直接跳过
const installedBlobs = new Map()
for (const rel of rels) {
  const file = path.join(installed, rel)
  if (!fs.existsSync(file)) continue
  installedBlobs.set(rel, blobSha(file))
}

const head = {
  hash: git(repoRoot, ['rev-parse', '--short', 'HEAD']).trim(),
  date: git(repoRoot, ['log', '-1', '--format=%ad', '--date=iso', 'HEAD']).trim(),
  subject: git(repoRoot, ['log', '-1', '--format=%s', 'HEAD']).trim(),
}

const lsTree = (commit) => {
  const map = new Map()
  const raw = execFileSync('git', ['ls-tree', '-r', '-z', commit], {
    cwd: repoRoot,
    maxBuffer: 1 << 28,
  }).toString('utf8')
  for (const entry of raw.split('\0')) {
    if (!entry) continue
    const [meta, file] = entry.split('\t')
    if (!file) continue
    map.set(file, meta.split(' ')[2])
  }
  return map
}

// 找安装包的来源快照：受版本控制文件命中率最高的那一段提交
const depth = Number(argOf('--depth') || 60)
const commits = git(repoRoot, ['rev-list', '--max-count=' + depth, 'HEAD'])
  .trim()
  .split('\n')
  .filter(Boolean)

const describe = (commit) => ({
  hash: commit,
  short: commit.slice(0, 7),
  date: git(repoRoot, ['log', '-1', '--format=%ad', '--date=iso', commit]).trim(),
  subject: git(repoRoot, ['log', '-1', '--format=%s', commit]).trim(),
})

let best
const ties = []
for (const commit of commits) {
  const tree = lsTree(commit)
  let tracked = 0
  let match = 0
  const missed = []
  for (const [rel, blob] of installedBlobs) {
    const want = tree.get(rel)
    if (!want) continue
    tracked += 1
    if (want === blob) match += 1
    else missed.push(rel)
  }
  const ratio = tracked ? match / tracked : 0
  const signature = missed.slice().sort().join('|')
  if (!best || ratio > best.ratio) {
    best = { ...describe(commit), tracked, match, ratio, missed, signature }
    ties.length = 0
    ties.push(best)
  } else if (ratio === best.ratio && signature === best.signature) {
    ties.push({ ...describe(commit), tracked, match, ratio })
  }
  if (ratio === 1) break
}
// rev-list 从新到旧：ties[0] 最新，最后一个最老
const oldest = ties[ties.length - 1]

// 与工作树对比
const diff = []
const missing = []
for (const rel of rels) {
  const mine = path.join(installed, rel)
  const theirs = path.join(repoRoot, rel)
  if (!fs.existsSync(mine)) continue
  if (!fs.existsSync(theirs)) missing.push(rel)
  else if (sha256(mine) !== sha256(theirs)) diff.push(rel)
}

// 仓库有、安装包里没有（只在安装包该有的目录里看，忽略只发布源码的扩展名）
const packedDirs = ['docs', 'runtime', 'skills', 'tests', 'extension', 'lib', 'vendor']
const skipped =
  /(^|\/)(__pycache__|node_modules|ext\/)(\/|$)|\.(ts|mts|map|pyc)$|\.bak-|\.v1-|\.npmignore$/
const trackedFiles = git(repoRoot, ['ls-files']).trim().split('\n').filter(Boolean)
// lib/ 是构建产物、不受版本控制，单独扫一遍 .js
const builtLib = fs.existsSync(path.join(repoRoot, 'lib'))
  ? walk(path.join(repoRoot, 'lib'))
      .filter((rel) => rel.endsWith('.js'))
      .map((rel) => 'lib/' + rel)
  : []
const added = [...new Set([...trackedFiles, ...builtLib])].filter(
  (rel) =>
    packedDirs.some((dir) => rel.startsWith(dir + '/')) &&
    !skipped.test(rel) &&
    !installedBlobs.has(rel),
)

const count = (file) => {
  const lock = readJson(path.join(file, 'tests/fixtures/capability.lock.json'))
  return lock
    ? { tools: lock.tools_count, families: lock.families_count, ops: lock.ops_count }
    : undefined
}
const counts = { installed: count(installed), repo: count(repoRoot) }

const same = rels.length - diff.length - missing.length
const identical = diff.length === 0 && missing.length === 0 && added.length === 0
const result = {
  repo: repoRoot,
  installed,
  installedVersion: installedPkg.version,
  repoVersion: repoPkg.version,
  installSource: manifest?.source,
  installedAt: manifest?.installedAt,
  head,
  snapshot: best,
  snapshotRange: { newest: ties[0], oldest },
  files: {
    installed: rels.length,
    same,
    diff: diff.length,
    missing: missing.length,
    added: added.length,
  },
  counts,
  identical,
  diffFiles: diff,
  addedFiles: added,
}

if (has('--json')) {
  console.log(JSON.stringify(result, null, 2))
  process.exit(identical ? 0 : 1)
}

line('仓库', repoRoot)
line('安装位置', installed)
line('安装版本', result.installedVersion + (manifest?.source ? '  (' + manifest.source + ')' : ''))
line('安装时间', manifest?.installedAt || '(无 manifest)')
line('仓库版本', result.repoVersion)
line('仓库 HEAD', head.hash + '  ' + head.date + '  ' + head.subject)
line(
  '来源快照',
  best
    ? best.short +
        '  ' +
        best.date +
        '  命中 ' +
        best.match +
        '/' +
        best.tracked +
        ' 个受版本控制的文件' +
        (ties.length > 1 ? '（自 ' + oldest.short + ' 起这些文件内容一致）' : '')
    : '在最近 ' + depth + ' 个提交里没有找到',
)
if (best && best.missed.length)
  line('未命中', best.missed.length + ' 个：' + best.missed.slice(0, 3).join(', '))
line(
  '工作树比较',
  rels.length +
    ' 个安装文件：' +
    same +
    ' 相同 / ' +
    diff.length +
    ' 不同 / ' +
    missing.length +
    ' 仓库没有',
)
line('仓库多出', added.length + ' 个文件' + (added.length ? '（安装后新增）' : ''))
if (counts.installed && counts.repo) {
  line(
    'catalog',
    '安装 ' +
      counts.installed.families +
      ' 族 / ' +
      counts.installed.ops +
      ' op —— 仓库 ' +
      counts.repo.families +
      ' 族 / ' +
      counts.repo.ops +
      ' op',
  )
}
line('结论', identical ? '相同：安装包就是当前工作树' : '不同：安装包是历史快照')

if (has('--verbose')) {
  if (diff.length) {
    console.log('\n不同的文件：')
    for (const rel of diff) console.log('  ! ' + rel)
  }
  if (added.length) {
    console.log('\n仓库多出的文件：')
    for (const rel of added) console.log('  + ' + rel)
  }
  if (missing.length) {
    console.log('\n安装有、仓库没有：')
    for (const rel of missing) console.log('  - ' + rel)
  }
}

process.exit(identical ? 0 : 1)
