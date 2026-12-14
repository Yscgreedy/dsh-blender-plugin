#!/usr/bin/env node
/**
 * 计数同步器：**catalog 是唯一真源**，本脚本把数字刷进各处展示文案。
 *
 * 用法：node scripts/sync_counts.mjs          # 写入（把过时数字刷新）
 *       node scripts/sync_counts.mjs --dry    # 只报告差异，不写
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const cat = (
  await import(pathToFileURL(path.join(ROOT, 'lib', 'runtime', 'engine.js')).href)
).catalogPayload({})
const fams = cat.families.length
const ops = cat.ops_count
const dry = process.argv.includes('--dry')
// 插件命令数只有一处真源：extension 注册表常量（tests/unit/python/test_addon_command_registry.py 断言它）。
// 这里直接读常量，避免再写一份会过期的字面量。
const registrySrc = fs.readFileSync(
  path.join(ROOT, 'extension', 'dsh_blender_bridge', 'command_registry.py'),
  'utf8',
)
const addonCommands = Number((registrySrc.match(/^REGISTERED_COMMAND_COUNT = (\d+)$/m) || [])[1])
if (!Number.isFinite(addonCommands)) {
  throw new Error(
    'sync_counts: 读不到 REGISTERED_COMMAND_COUNT（extension/dsh_blender_bridge/command_registry.py）',
  )
}

const targets = [
  // 3.1：plan 能力并入 src/tools/op/index.ts（入口 src/index.ts 只做 re-export）。
  {
    file: path.join(ROOT, 'src', 'tools', 'op', 'index.ts'),
    pairs: [
      [
        /(\d+ family \/ \d+ op；op=catalog 看目录)/,
        fams + ' family / ' + ops + ' op；op=catalog 看目录',
      ],
    ],
  },
  // AGENTS.md 两份都要刷：工作区那份（contract/single-source.test.ts 校验）和**仓内那份**
  // （随插件发布、被助手自动加载的项目说明）。
  // 三种写法都出现过：2.6.0「33 个 family / 217 个 op」、2.6.1「33 family / 217 op」、
  // 还有速查里的「catalog（33/217）」与故障表的「catalog 不是 33-217」。
  // 同一句在一份文件里出现多次，必须 /g，否则只刷第一处（实测就漏过）。
  ...[path.join(ROOT, '..', 'AGENTS.md'), path.join(ROOT, 'AGENTS.md')].map((file) => ({
    file,
    pairs: [
      [/\d+ (?:个 )?family \/ \d+ (?:个 )?op/g, fams + ' 个 family / ' + ops + ' 个 op'],
      // English form used by the repo AGENTS.md: "39 families / 283 ops"
      [/\d+ famil(?:y|ies) \/ \d+ ops/g, fams + ' families / ' + ops + ' ops'],
      // "283 ops / 23 addon commands"
      [/\d+ ops \/ \d+ addon commands/g, ops + ' ops / ' + addonCommands + ' addon commands'],
      [/catalog（\d+\/\d+）/g, 'catalog（' + fams + '/' + ops + '）'],
      [/catalog 不是 \d+-\d+/g, 'catalog 不是 ' + fams + '-' + ops],
    ],
  })),
  // renderHandoff（子代理交接块）里的能力族数字会被主模型**原样粘进子代理提示词**，
  // 错一个数字就让 agent 少查一族。catalog 是唯一真源，这句话也并入同步集。
  {
    file: path.join(ROOT, 'runtime', 'classes.ts'),
    pairs: [[/看 \d+ 个能力族/g, '看 ' + fams + ' 个能力族']],
  },
]

// 文档也要刷：操作教程与随包 skill（两者都会被用户/AI 当事实源读）。
for (const rel of ['docs/操作教程.md', 'skills/blender-modeling/SKILL.md']) {
  targets.push({
    file: path.join(ROOT, rel),
    pairs: [
      [/\d+ family \/ \d+ op/g, fams + ' family / ' + ops + ' op'],
      [/\d+ 个 family \/ \d+ 个 op/g, fams + ' 个 family / ' + ops + ' 个 op'],
    ],
  })
}

// 2026-11-20：其余"当前口径"文档/入口同样锁死计数（CHANGELOG 与 Mixar 差距分析是历史
// 记录，保留当时的 36/264 原文，不在此列）。新增 op 时这里会自动跟着 catalog 走。
for (const rel of [
  'llms.txt',
  'README.md',
  'docs/zh/README.md',
  'docs/architecture.md',
  'tests/BEHAVIOR_MATRIX.md',
  'package.json',
  'docs/AI-安装提示词.md',
  'docs/DSH-更新适配.md',
  'docs/配置参考.md',
  'docs/部署SOP.md',
  'docs/给第三方的安装清单.md',
  'docs/宿主集成-接口契约-v2.3增补.md',
  'docs/OCCT后端-接入计划.md',
  'src/index.ts',
  'src/tools/op/execute.ts',
  'tests/fixtures/README.md',
]) {
  targets.push({
    file: path.join(ROOT, rel),
    pairs: [
      [/\d+ family \/ \d+ op/g, fams + ' family / ' + ops + ' op'],
      [/\d+ families \/ \d+ ops/g, fams + ' families / ' + ops + ' ops'],
      // 行为矩阵的族目录行（"39 家族目录契约"）：漏了这一条，加族时 259 行会整体漂移。
      [/\d+ 家族目录契约/g, fams + ' 家族目录契约'],
      [/\d+ 个 family \/ \d+ 个 op/g, fams + ' 个 family / ' + ops + ' 个 op'],
      [/\d+ plan families \/ \d+ op entries/g, fams + ' plan families / ' + ops + ' op entries'],
      [/\d+ operations\b/g, ops + ' operations'],
      [/复核 \d+\/\d+/g, '复核 ' + fams + '/' + ops],
      [/catalog 的 \d+\/\d+/g, 'catalog 的 ' + fams + '/' + ops],
      [/catalog 不是 \d+\/\d+/g, 'catalog 不是 ' + fams + '/' + ops],
      [/\d+\/\d+ catalog/g, fams + '/' + ops + ' catalog'],
    ],
  })
}

let changed = 0
for (const t of targets) {
  if (!fs.existsSync(t.file)) {
    console.log('跳过（不存在）: ' + t.file)
    continue
  }
  const s = fs.readFileSync(t.file, 'utf8')
  let s2 = s
  for (const [re, rep] of t.pairs) s2 = s2.replace(re, rep)
  if (s2 === s) {
    console.log('已一致: ' + path.basename(t.file))
    continue
  }
  if (dry) {
    console.log('需更新(dry): ' + t.file)
  } else {
    fs.writeFileSync(t.file, s2, 'utf8')
    console.log('已更新: ' + t.file)
  }
  changed++
}
console.log(
  'catalog 现算：' +
    fams +
    ' family / ' +
    ops +
    ' op；' +
    (dry ? '需改 ' : '已改 ') +
    changed +
    ' 个文件',
)
