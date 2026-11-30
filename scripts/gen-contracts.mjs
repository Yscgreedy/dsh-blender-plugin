#!/usr/bin/env node
// @ts-check
/**
 * scripts/gen-contracts.mjs —— config/contracts.json 的 families 段生成器。
 *
 * 真源：runtime/catalog/data.ts 的 PLAN_CATALOG（family 集合与顺序）。
 * 例外：config/family-aliases.json（api/table 非恒等、host-side 家族、subset 别名、pythonExtras）。
 * 手写段：pythonTables（Python 侧入口定位表，与 family 集合不是一一对应，保持手写）。
 *
 * 用法：
 *   node scripts/gen-contracts.mjs            # 写回 config/contracts.json
 *   node scripts/gen-contracts.mjs --check    # 与磁盘比对，不一致 exit 1
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const CONTRACTS = path.join(ROOT, 'config', 'contracts.json')
const ALIASES = path.join(ROOT, 'config', 'family-aliases.json')
const CATALOG = path.join(ROOT, 'lib', 'runtime', 'catalog', 'data.js')

const check = process.argv.includes('--check')

const catalog = await import(new URL('file://' + CATALOG.replace(/\\/g, '/')))
const families = catalog.PLAN_CATALOG.map((row) => String(row.f))
const aliases = JSON.parse(readFileSync(ALIASES, 'utf8')).families || {}
const current = JSON.parse(readFileSync(CONTRACTS, 'utf8'))

const unknown = Object.keys(aliases).filter((f) => !families.includes(f))
if (unknown.length) {
  console.error('gen-contracts: family-aliases 里有 catalog 不存在的 family: ' + unknown.join(', '))
  process.exit(1)
}

/** 生成的 families 段：顺序 = catalog 顺序。 */
const generated = {}
for (const f of families) {
  const alias = aliases[f] || {}
  if (alias.host) {
    generated[f] = { host: alias.host, hostReason: alias.hostReason }
    continue
  }
  const entry = {
    api: alias.api || 'dsh_' + f + '_api',
    table: alias.table || f,
  }
  if (alias.mode) entry.mode = alias.mode
  if (alias.aliases) entry.aliases = alias.aliases
  if (alias.hostOps) entry.hostOps = alias.hostOps
  if (alias.pythonExtras) entry.pythonExtras = alias.pythonExtras
  generated[f] = entry
}

const next = {
  version: current.version,
  note:
    'GENERATED families 段（scripts/gen-contracts.mjs）：源 runtime/catalog/data.ts 的 PLAN_CATALOG + config/family-aliases.json。' +
    'pythonTables 仍手写（Python 侧入口定位表）。不要手改 families —— 跑 npm run gen:contracts。',
  pythonTables: current.pythonTables,
  families: generated,
}

const nextText = JSON.stringify(next, null, 2) + '\n'
const currentFamilies = JSON.stringify(current.families)
const nextFamilies = JSON.stringify(next.families)

if (check) {
  if (currentFamilies !== nextFamilies) {
    console.error('check-contracts: families 段与生成结果不一致（跑 npm run gen:contracts）')
    const a = Object.keys(JSON.parse(currentFamilies))
    const b = Object.keys(JSON.parse(nextFamilies))
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      console.error('  顺序/集合：磁盘 ' + a.length + ' 条，生成 ' + b.length + ' 条')
    }
    process.exit(1)
  }
  console.log(
    'check-contracts: OK (' +
      families.length +
      ' families, ' +
      Object.keys(next.pythonTables).length +
      ' pythonTables)',
  )
  process.exit(0)
}

writeFileSync(CONTRACTS, nextText)
console.log('gen-contracts: 写入 ' + families.length + ' families（pythonTables 保持手写）')
