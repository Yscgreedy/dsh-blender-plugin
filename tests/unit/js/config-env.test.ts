import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ENV_NAMES,
  ENV_SCHEMA,
  envSnapshot,
  envValue,
  readEnv,
} from '../../../runtime/config/env.js'
import { GATEWAY_DEFAULT_PORT } from '../../../runtime/transport/gateway-schema.generated.js'
import { pkgPath } from '../../helpers/pkg'

// config 拆分（docs/待办收益审计-2026-11-30.md）：环境变量从散落的
// `readString(process.env.X)` 收进声明式表 runtime/config/env.ts。
//
// 这一层要防的是「配置看着对但不生效」：读了一个没声明的名字、声明了却没人读、
// 默认值只在文档里对、或者某个键悄悄多出一个别名。所以本文件的门都是双向的：
//   源码 → 表（runtime/config.ts 里不许再有 process.env 直读）
//   表 → 源码（每个声明都必须有消费它的文件）
//   表 → 文档（除显式登记的文档缺口外，每个名字都要出现在 docs/配置参考.md）

const CONFIG_SOURCE = fs.readFileSync(pkgPath('runtime/config.ts'), 'utf8')

describe('declarative env schema', () => {
  it('lists every declared name once, in sorted order', () => {
    expect(ENV_NAMES.length).toBeGreaterThan(10)
    expect([...ENV_NAMES]).toEqual([...ENV_NAMES].sort())
    expect(new Set(ENV_NAMES).size).toBe(ENV_NAMES.length)
  })

  it('gives every entry a real owner, an optional file key and a documented default', () => {
    for (const [name, setting] of Object.entries(ENV_SCHEMA)) {
      expect(name, name).toMatch(/^(?:DSH_[A-Z0-9_]+|BLENDER_[A-Z0-9_]+)$/)
      expect(['config', 'blender-detect', 'diagnostic'], name).toContain(setting.owner)
      expect(setting.fallback === null || typeof setting.fallback === 'string', name).toBe(true)
      expect(setting.fileKey === null || typeof setting.fileKey === 'string', name).toBe(true)
      const gap = (setting as { docGap: string | null }).docGap
      expect(gap === null || gap.length >= 16, name).toBe(true)
    }
  })

  it('pins the documented defaults to the code constants', () => {
    expect(ENV_SCHEMA.DSH_BLENDER_GATEWAY_PORT.fallback).toBe(String(GATEWAY_DEFAULT_PORT))
    expect(ENV_SCHEMA.DSH_BLENDER_HTTP_PORT.fallback).toBe(String(GATEWAY_DEFAULT_PORT))
    expect(ENV_SCHEMA.DSH_BLENDER_ADDON_HOST.fallback).toBe('127.0.0.1')
    expect(ENV_SCHEMA.DSH_BLENDER_ADDON_PORT.fallback).toBe('9876')
    expect(ENV_SCHEMA.DSH_BLENDER_WORKER_PORT.fallback).toBe('9879')
    expect(ENV_SCHEMA.DSH_WORKER_PORT.fallback).toBe('9879')
    expect(ENV_SCHEMA.DSH_BLENDER_LEASE_TTL_MS.fallback).toBe('600000')
    expect(ENV_SCHEMA.DSH_BLENDER_LAUNCH_AGENT_URL.fallback).toBe('http://127.0.0.1:9878')
  })
})

describe('schema gates', () => {
  // 2026-12-05 现场：trace 原本只有环境变量一个入口，而用户最自然的打开方式是写
  // `~/.dsh/.env` —— 恰是 DSH 宿主唯一的硬错误路径（整个 `DSH_` 前缀 bootstrap-only，
  // 启动期直接抛 DesktopHostFatalError）。所以「运行期消费的配置键」必须有 fileKey：
  // 只有 .env 一个入口等于把用户往炸机的路上推。这条门锁住那个缺口。
  it('gives every runtime config key a file key, not an env-only entry point', () => {
    const ENV_ONLY = new Set<string>([
      // 配置文件自身的路径：它只能来自启动环境
      'DSH_BLENDER_CONFIG',
    ])
    const missing: string[] = []
    for (const [name, setting] of Object.entries(ENV_SCHEMA)) {
      if (setting.owner !== 'config') continue
      if (setting.fileKey === null && !ENV_ONLY.has(name)) missing.push(name)
    }
    expect(missing).toEqual([])
  })

  it('leaves no undeclared direct process.env read in runtime/config.ts', () => {
    const direct = [...CONFIG_SOURCE.matchAll(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g)].map(
      (m) => m[1],
    )
    expect(direct).toEqual([])
  })

  it('keeps every declared name consumed by the file that owns it', () => {
    const detect = fs.readFileSync(pkgPath('runtime/blender-detect.ts'), 'utf8')
    for (const [name, setting] of Object.entries(ENV_SCHEMA)) {
      if (setting.owner === 'blender-detect') {
        // 探测层按对象字段读取（d.env.DSH_BLENDER_EXE），不是字符串实参
        expect(detect, name).toContain(name)
      } else {
        expect(CONFIG_SOURCE, name).toContain("'" + name + "'")
      }
    }
  })

  it('documents every declared name and locks the known gaps to an explicit list', () => {
    const docsPath = pkgPath('docs', '配置参考.md')
    let docs: string
    try {
      docs = fs.readFileSync(docsPath, 'utf8')
    } catch (e) {
      throw new Error('docs/配置参考.md 缺失：环境变量表的文档真源不存在', { cause: e })
    }
    const missing: string[] = []
    const gaps: string[] = []
    for (const [name, setting] of Object.entries(ENV_SCHEMA)) {
      if (setting.docGap === null) {
        if (!docs.includes(name)) missing.push(name)
      } else {
        gaps.push(name)
      }
    }
    expect(missing).toEqual([])
    // 文档缺口是显式清单：补了文档要同时删 ENV_SCHEMA 的 docGap；新增缺口必须改这里。
    expect(gaps).toEqual([])
  })
})

describe('readEnv / envValue', () => {
  it('treats unset and empty as not configured', () => {
    expect(readEnv('DSH_BLENDER_HOLDER', {})).toBeNull()
    expect(readEnv('DSH_BLENDER_HOLDER', { DSH_BLENDER_HOLDER: '' })).toBeNull()
  })

  it('returns the raw value with a generated source marker', () => {
    expect(readEnv('DSH_BLENDER_HOLDER', { DSH_BLENDER_HOLDER: 'test-holder' })).toEqual({
      value: 'test-holder',
      source: 'env:DSH_BLENDER_HOLDER',
    })
  })

  it('does not trim or coerce (same semantics as readString(process.env.X))', () => {
    expect(readEnv('DSH_BLENDER_HOLDER', { DSH_BLENDER_HOLDER: '  padded  ' })?.value).toBe(
      '  padded  ',
    )
    expect(envValue('DSH_BLENDER_WORKDIR', { DSH_BLENDER_WORKDIR: 'C:\\rt' })).toBe('C:\\rt')
  })

  it('reads the real process.env when no map is injected', () => {
    const before = process.env.DSH_BLENDER_HOLDER
    process.env.DSH_BLENDER_HOLDER = 'probe-holder'
    try {
      expect(envValue('DSH_BLENDER_HOLDER')).toBe('probe-holder')
      expect(readEnv('DSH_BLENDER_HOLDER')?.source).toBe('env:DSH_BLENDER_HOLDER')
    } finally {
      if (before === undefined) delete process.env.DSH_BLENDER_HOLDER
      else process.env.DSH_BLENDER_HOLDER = before
    }
  })
})

describe('envSnapshot', () => {
  it('keeps the requested keys in order and null for unset ones', () => {
    const snap = envSnapshot(
      ['DSH_BLENDER_WORKDIR', 'DSH_BLENDER_HTTP_PORT', 'DSH_BLENDER_CONFIG'],
      { DSH_BLENDER_CONFIG: 'C:\\cfg.json' },
    )
    expect(Object.keys(snap)).toEqual([
      'DSH_BLENDER_WORKDIR',
      'DSH_BLENDER_HTTP_PORT',
      'DSH_BLENDER_CONFIG',
    ])
    expect(snap).toEqual({
      DSH_BLENDER_WORKDIR: null,
      DSH_BLENDER_HTTP_PORT: null,
      DSH_BLENDER_CONFIG: 'C:\\cfg.json',
    })
  })
})

// 端到端：真的起一个干净 Node 进程 import 构建产物 lib/runtime/config.js —— 环境变量
// 与配置文件都在 import 期求值，只有子进程能证明「env 优先 + 来源标记」没被这刀改掉。
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-config-env-home-'))
afterAll(() => {
  try {
    fs.rmSync(FAKE_HOME, { recursive: true, force: true })
  } catch (e) {
    /* best-effort temp cleanup */
  }
})

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    // 清掉所有能改变配置结果的变量：测试机的 ~/.dsh 配置也要隔离掉（HOME 指到临时目录）
    if (
      /^(?:DSH_BLENDER_.*|BLENDER_USER_(?:CONFIG|SCRIPTS)|DSH_WORKER_PORT|HOME|USERPROFILE)$/.test(
        key,
      )
    )
      continue
    env[key] = value
  }
  env.HOME = FAKE_HOME
  env.USERPROFILE = FAKE_HOME
  env.DSH_BLENDER_CONFIG = path.join(FAKE_HOME, 'does-not-exist.json')
  return Object.assign(env, extra)
}

function resolvedConfig(extra: Record<string, string> = {}) {
  const code =
    'import(' +
    JSON.stringify(pathToFileURL(pkgPath('lib', 'runtime', 'config.js')).href) +
    ').then((m) => console.log(JSON.stringify({ features: m.CFG.features, trace: m.CFG.trace, env: m.describeConfig().env })))'
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: cleanEnv(extra),
    timeout: 30000,
  })
  const line = String(raw).trim().split('\n').pop() || '{}'
  return JSON.parse(line) as {
    features: {
      virtualGui: string
      source: string
      virtualGuiMax: number
      virtualGuiMaxSource: string
    }
    trace: { mode: string; source: string }
    env: Record<string, string | null>
  }
}

describe('runtime/config.ts resolved through the env schema', () => {
  it('attributes the virtual-gui feature to the environment when set', () => {
    const out = resolvedConfig({ DSH_BLENDER_VIRTUAL_GUI: 'on' })
    expect(out.features.virtualGui).toBe('on')
    expect(out.features.source).toBe('env:DSH_BLENDER_VIRTUAL_GUI')
  })

  it('falls back to the default source and the documented snapshot when nothing is set', () => {
    const out = resolvedConfig()
    expect(out.features.virtualGui).toBe('')
    expect(out.features.source).toBe('default')
    expect(out.features.virtualGuiMaxSource).toBe('default')
    expect(out.trace).toEqual({ mode: 'off', source: 'default' })
    expect(out.env).toEqual({
      DSH_BLENDER_WORKDIR: null,
      DSH_BLENDER_EXE: null,
      DSH_BLENDER_HTTP_PORT: null,
      DSH_BLENDER_ADDON_PROTOCOL: null,
      DSH_BLENDER_CONFIG: path.join(FAKE_HOME, 'does-not-exist.json'),
      DSH_BLENDER_TRACE: null,
    })
  })

  it('resolves DSH_BLENDER_TRACE to mode 1 / verbose when configured', () => {
    const out1 = resolvedConfig({ DSH_BLENDER_TRACE: '1' })
    expect(out1.trace).toEqual({ mode: '1', source: 'env:DSH_BLENDER_TRACE' })
    const outV = resolvedConfig({ DSH_BLENDER_TRACE: 'verbose' })
    expect(outV.trace).toEqual({ mode: 'verbose', source: 'env:DSH_BLENDER_TRACE' })
  })

  // 2026-12-05 现场：DSH 宿主的 loadLayeredEnv 把整个 `DSH_` 前缀当 bootstrap-only，
  // 在 ~/.dsh/.env 写 DSH_BLENDER_TRACE=1 会让宿主启动期抛错。所以 trace 必须有
  // 「配置文件」这条路 —— 否则打开它的唯一入口正好是唯一会炸的那条。
  it('reads trace from the plugin config file when no env override is present', () => {
    const file = path.join(FAKE_HOME, 'trace-config.json')
    fs.writeFileSync(file, JSON.stringify({ trace: '1' }), 'utf8')
    const out = resolvedConfig({ DSH_BLENDER_CONFIG: file })
    expect(out.trace).toEqual({ mode: '1', source: 'file:' + file + ':trace' })
    // 诊断口径：env 快照仍是 null，说明生效的是配置文件而不是 .env
    expect(out.env.DSH_BLENDER_TRACE).toBeNull()
  })

  it('accepts the object form {"trace":{"mode":"verbose"}} and lets env win', () => {
    const file = path.join(FAKE_HOME, 'trace-config-obj.json')
    fs.writeFileSync(file, JSON.stringify({ trace: { mode: 'verbose' } }), 'utf8')
    const out = resolvedConfig({ DSH_BLENDER_CONFIG: file })
    expect(out.trace).toEqual({ mode: 'verbose', source: 'file:' + file + ':trace' })
    const overridden = resolvedConfig({ DSH_BLENDER_CONFIG: file, DSH_BLENDER_TRACE: 'off' })
    expect(overridden.trace).toEqual({ mode: 'off', source: 'env:DSH_BLENDER_TRACE' })
  })
})
