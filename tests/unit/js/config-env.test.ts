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
      expect(
        ['config', 'blender-detect', 'diagnostic', 'config-image', 'consent', 'display'],
        name,
      ).toContain(setting.owner)
      expect(setting.fallback === null || typeof setting.fallback === 'string', name).toBe(true)
      expect(setting.fileKey === null || typeof setting.fileKey === 'string', name).toBe(true)
      const gap = (setting as { docGap: string | null }).docGap
      expect(gap === null || gap.length >= 16, name).toBe(true)
    }
  })

  it('pins the documented defaults to the code constants', () => {
    expect(ENV_SCHEMA.DSH_BLENDER_GATEWAY_PORT.fallback).toBe(String(GATEWAY_DEFAULT_PORT))
    expect(ENV_SCHEMA.DSH_BLENDER_EXE.fileKey).toBe('blenderExe')
    expect(ENV_SCHEMA.DSH_BLENDER_ADDON_HOST.fallback).toBe('127.0.0.1')
    expect(ENV_SCHEMA.DSH_BLENDER_ADDON_PORT.fallback).toBe('9876')
    expect(ENV_SCHEMA.DSH_BLENDER_WORKER_PORT.fallback).toBe('9879')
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
    // owner → 允许的消费文件。解析器各自保留（降级口径不同），但名字只有 ENV_SCHEMA 一份：
    // 任何一侧新增/改名都会让这条门红。
    const OWNER_FILES: Record<string, string[]> = {
      config: ['runtime/config.ts'],
      diagnostic: ['runtime/config.ts'],
      // 探测层按对象字段读取（d.env.DSH_BLENDER_EXE），不是字符串实参
      'blender-detect': ['runtime/blender-detect.ts'],
      'config-image': ['runtime/config-image.ts'],
      consent: [
        'runtime/core/sessions/consent-policy.ts',
        'runtime/core/sessions/consent-requests.ts',
        'runtime/core/sessions/display-gate.ts',
      ],
      display: ['runtime/display/helper-path.ts'],
    }
    for (const [name, setting] of Object.entries(ENV_SCHEMA)) {
      const files = OWNER_FILES[setting.owner]
      expect(files, name + ' 的 owner=' + setting.owner + ' 没有登记消费方').toBeTruthy()
      const hit = files.filter((rel) => fs.readFileSync(pkgPath(rel), 'utf8').includes(name))
      expect(hit.length, name + ' 在 ' + files.join(' / ') + ' 里没人消费').toBeGreaterThan(0)
    }
  })

  it('leaves no undeclared DSH_ read in runtime/** and src/**', () => {
    // 「表外键」是配置看着对但不生效的主因：新键从侧门进来，doctor 与文档都看不到它。
    // 这里只放两类：① 有自己解析器但名字仍登记在别处的（队列四键）；
    // ② 纯内部/子进程契约（不该让用户配，就不该出现在公开表里）。
    const ALLOWED: Record<string, string> = {
      DSH_BLENDER_QUEUE_GPU: '队列容量四键在 runtime/config-queue.ts 里解析（含 invalid:env 降级）',
      DSH_BLENDER_QUEUE_CPU: '队列容量四键在 runtime/config-queue.ts 里解析（含 invalid:env 降级）',
      DSH_BLENDER_QUEUE_PENDING:
        '队列容量四键在 runtime/config-queue.ts 里解析（含 invalid:env 降级）',
      DSH_BLENDER_QUEUE_OWNER_QUOTA:
        '队列容量四键在 runtime/config-queue.ts 里解析（含 invalid:env 降级）',
      DSH_SESSION: '会话名，由 engine/assemble.ts 从 host 注入或 process.pid 推导，不是配置键',
      DSH_HOST_ID: '宿主注入的身份事实（gateway/owner.ts），用户不该也不能改',
      DSH_BLENDER_MCP_APP_TRACE_KEY: 'Desktop 宿主注入自有 Gateway 的临时凭据，启动读取后移出环境',
      DSH_QUEUE_STATE: '作业队列状态文件覆盖，纯排错用（runtime/core/queue/store.ts）',
      DSH_RENDER_STALE_MS: '渲染守卫的过期阈值，纯内部（runtime/core/render-state.ts）',
      DSH_TRAJ: '轨迹落盘开关（0/false 关闭），排障时才用（runtime/execution/trajectory）',
      DSH_TRAJ_FULL: '轨迹全量模式，排障时才用（runtime/execution/trajectory）',
      DSH_TRAJ_MAX_BYTES: '轨迹单文件上限，排障时才用（runtime/execution/trajectory）',
      DSH_WORKER_TTL_MS: 'session 池空闲回收 TTL（内部路由用，不对用户承诺）',
      DSHBB_GATEWAY_PORT: '传给 Windows helper 子进程的扩展契约（display/win-hidden-desktop.ts）',
      DSHBB_INSTANCE_ID: '传给 Windows helper 子进程的扩展契约（display/win-hidden-desktop.ts）',
      DSHBB_SESSION_KIND: '传给 Windows helper 子进程的扩展契约（display/win-hidden-desktop.ts）',
      DSH_BLENDER_SERVER:
        'Gateway 入口脚本覆盖（src/constants.ts，文档在表内，非 runtime/config.ts 消费）',
      DSH_BLENDER_TEST_NO_SPAWN: '测试专用护栏，禁止单测拉起真实后端（src/host/backend/index.ts）',
      DSH_SESSION_ID: '宿主注入的会话标识（src/host/exec-context.ts）',
      DSH_BLENDER_WORKSPACE: '相对路径解析基准第三档，宿主/用户工作区（src/host/workspace.ts）',
      DSH_WORKSPACE: '相对路径解析基准第三档，宿主工作区（src/host/workspace.ts）',
      DSH_PROJECT_DIR: '相对路径解析基准第三档，项目目录（src/host/workspace.ts）',
    }
    const names = new Map<string, string[]>()
    const scan = (dir: string): void => {
      for (const entry of fs.readdirSync(pkgPath(dir), { withFileTypes: true })) {
        const rel = dir + '/' + entry.name
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'venv' || entry.name === 'ext')
            continue
          scan(rel)
          continue
        }
        if (!entry.name.endsWith('.ts')) continue
        const text = fs.readFileSync(pkgPath(rel), 'utf8')
        for (const m of text.matchAll(
          /(?:process\.env|env)\.(DSH[A-Z0-9_]*)|(?:process\.env|env)\[\s*['"](DSH[A-Z0-9_]*)['"]\s*\]/g,
        )) {
          const name = m[1] || m[2]
          if (!name || name in ENV_SCHEMA || name in ALLOWED) continue
          names.set(name, [...(names.get(name) || []), rel])
        }
      }
    }
    scan('runtime')
    scan('src')
    expect([...names.keys()].sort()).toEqual([])
  })

  it('locks the 3.4.1 removals: no startup-only env names come back', () => {
    // 这些键只能从启动环境设置，而用户最自然的写法（.env）会让 DSH 宿主启动期直接抛错。
    // 功能都有安全通道：POST /launch 的 waitMs / features.virtualGuiHandshakeMs / forceNoAddon 参数 /
    // DSH_OUTDIR / DSH_BLENDER_SERVER / DSH_BLENDER_WORKER_PORT+workerPort / gatewayPort / --port。
    const REMOVED = [
      'DSH_BLENDER_LAUNCH_WAIT_MS',
      'DSH_VIRTUAL_GUI_HANDSHAKE_TIMEOUT_MS',
      'DSH_BLENDER_FORCE_NO_ADDON',
      'DSH_BLENDER_GATEWAY_ENTRY',
      'DSH_WORK_DIR',
      'DSH_WORKER_PORT',
      'DSH_BLENDER_HTTP_PORT',
      'VIEWPORT_PORT',
    ]
    for (const name of REMOVED) {
      expect(name in ENV_SCHEMA, name + ' 不该再出现在 ENV_SCHEMA').toBe(false)
    }
    const roots = ['runtime', 'src', 'scripts']
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(pkgPath(dir), { withFileTypes: true })) {
        const rel = dir + '/' + entry.name
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'venv' || entry.name === 'ext')
            continue
          walk(rel)
          continue
        }
        if (!/\.(ts|mjs|js|py)$/.test(entry.name)) continue
        const text = fs.readFileSync(pkgPath(rel), 'utf8')
        for (const name of REMOVED) if (text.includes(name)) offenders.push(rel + ' → ' + name)
      }
    }
    for (const root of roots) walk(root)
    expect(offenders).toEqual([])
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
      ['DSH_BLENDER_WORKDIR', 'DSH_BLENDER_GATEWAY_PORT', 'DSH_BLENDER_CONFIG'],
      { DSH_BLENDER_CONFIG: 'C:\\cfg.json' },
    )
    expect(Object.keys(snap)).toEqual([
      'DSH_BLENDER_WORKDIR',
      'DSH_BLENDER_GATEWAY_PORT',
      'DSH_BLENDER_CONFIG',
    ])
    expect(snap).toEqual({
      DSH_BLENDER_WORKDIR: null,
      DSH_BLENDER_GATEWAY_PORT: null,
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
    if (/^(?:DSH_.*|BLENDER_USER_.*|HOME|USERPROFILE)$/.test(key)) continue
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
      virtualGuiHandshakeMs: number
      virtualGuiHandshakeSource: string
    }
    trace: { configFile: string; source: string }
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
    expect(out.trace.source).toBe('trace-config')
    expect(out.trace.configFile).toMatch(/dsh-blender\.trace\.json$/)
    expect(out.env).toEqual({
      DSH_BLENDER_WORKDIR: null,
      DSH_BLENDER_EXE: null,
      DSH_BLENDER_GATEWAY_PORT: null,
      DSH_BLENDER_ADDON_PROTOCOL: null,
      DSH_BLENDER_CONFIG: path.join(FAKE_HOME, 'does-not-exist.json'),
    })
  })

  it('removes DSH_BLENDER_TRACE from ENV_SCHEMA and ignores env/file trace overrides (#78)', () => {
    expect('DSH_BLENDER_TRACE' in ENV_SCHEMA).toBe(false)
    const file = path.join(FAKE_HOME, 'trace-config-ignored.json')
    fs.writeFileSync(file, JSON.stringify({ trace: 'verbose' }), 'utf8')
    const out = resolvedConfig({ DSH_BLENDER_CONFIG: file, DSH_BLENDER_TRACE: 'verbose' })
    expect(out.trace.source).toBe('trace-config')
    expect(out.env).not.toHaveProperty('DSH_BLENDER_TRACE')
  })

  it('does not expose the Desktop Trace credential as public configuration or in child environments', () => {
    const key = 'DSH_BLENDER_MCP_APP_TRACE_KEY'
    const canary = 'b065a93f'.repeat(8)
    expect(ENV_NAMES).not.toContain(key)
    const traceEntry = pkgPath('lib', 'runtime', 'http', 'routes', 'session', 'app-trace.js')
    const code = [
      'await import(' + JSON.stringify(pathToFileURL(traceEntry).href) + ')',
      'const { describeConfig } = await import(' +
        JSON.stringify(pathToFileURL(pkgPath('lib', 'runtime', 'config.js')).href) +
        ')',
      'console.log(JSON.stringify({ present: Object.hasOwn(process.env, ' +
        JSON.stringify(key) +
        '), diagnostics: describeConfig() }))',
    ].join('\n')
    const raw = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      env: cleanEnv({ [key]: canary }),
      timeout: 30000,
    })
    expect(raw).not.toContain(key)
    expect(raw).not.toContain(canary)
    expect(JSON.parse(raw.trim().split('\n').pop() || '{}')).toHaveProperty('present', false)
  })

  it('loads features.virtualGuiHandshakeMs from config file and clamps to 5–300 s', () => {
    const file = path.join(FAKE_HOME, 'handshake-timeout.json')
    const loadWith = (val: unknown) => {
      fs.writeFileSync(file, JSON.stringify({ features: { virtualGuiHandshakeMs: val } }), 'utf8')
      return resolvedConfig({ DSH_BLENDER_CONFIG: file })
    }
    const valid = loadWith(90_000)
    expect(valid.features.virtualGuiHandshakeMs).toBe(90_000)
    expect(valid.features.virtualGuiHandshakeSource).toMatch(/^file:/)

    expect(loadWith(100).features.virtualGuiHandshakeMs).toBe(5_000)
    expect(loadWith(999_999).features.virtualGuiHandshakeMs).toBe(300_000)

    const invalid = loadWith('abc')
    expect(invalid.features.virtualGuiHandshakeMs).toBe(60_000)
    expect(invalid.features.virtualGuiHandshakeSource).toBe('default')

    const zero = loadWith(0)
    expect(zero.features.virtualGuiHandshakeMs).toBe(60_000)
    expect(zero.features.virtualGuiHandshakeSource).toBe('default')
  })
})
