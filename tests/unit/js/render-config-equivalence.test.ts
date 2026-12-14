import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterAll, describe, expect, it } from 'vitest'
import { buildJobArgs } from '../../../runtime/core/queue/job-args.js'
import type { JobRecord } from '../../../runtime/core/queue/types.js'
import {
  RenderConfigError,
  buildRenderConfig,
  renderConfigPrelude,
  type RenderConfig,
} from '../../../runtime/execution/render-config.js'
import { PKG_ROOT, pkgPath } from '../../helpers/pkg'

/**
 * issue #19（抽取阶段）的「行为不变」证明。
 *
 * 不比源码文本，也不承诺线缆字节相等（注入形式本来就变了）。这里比对的是
 * **落到 bpy 的设置集合 + DSH_RENDER 回执 + 退出码**：
 *   · 黄金数据 tests/fixtures/render-prelude-legacy.json 由 origin/main@ec97414 的旧前导
 *     在伪 bpy 下真实执行得到（见 fixture.source）；
 *   · 同一组参数走新前导（buildJobArgs → render-config → apply.py）再跑一次；
 *   · 两者必须逐字段一致；失败用例只要求同样失败（error 类型一致、状态一致）。
 *
 * 对拍装置本身也要能被证伪：mutation 用例故意改掉 samples / output 一位，
 * 断言比较结果必须变红（否则这组对拍只是「跑通了」）。
 *
 * 批量执行：用例数从 1 次进程/用例降到全文件 1 次（prelude_probe.py --batch）——
 * 正常路径同进程跑（state/receipt 是进程内快照），会 os._exit(1) 的失败路径仍走子进程
 * （并发）。**逐案断言不变**，只是把「起进程」这一步集中起来。
 */
const PY = process.env.PYTHON || 'python'
const PROBE = pkgPath('tests', 'helpers', 'prelude_probe.py')
/**
 * 19b 有意改变的两条输入路径（其余用例必须与旧实现等价）：
 *   · device-unknown：未知 device 从「静默 auto」改成起进程前 fail-closed；
 *   · camera-true：场景没有相机时从「静默 no-op」改成失败（fixture 的 fake 场景没有相机）。
 */
const CHANGED_IN_19B: Record<string, 'invalid' | 'apply_failed'> = {
  'device-unknown': 'invalid',
  'camera-true': 'apply_failed',
}

interface LegacyCase {
  name: string
  params: Record<string, unknown>
  spec: Record<string, unknown>
  ok: boolean
  exit: number
  state: Record<string, unknown>
  receipt: Record<string, unknown> | null
  errorKind: string | null
  /** issue #90 有意改写的用例：旧实现抓到的落盘路径（fixture 保留现场）。 */
  legacyFilepath?: string
  changedIn?: string
}

interface ProbeResult {
  ok: boolean
  exit: number
  state: Record<string, unknown>
  receipt: Record<string, unknown> | null
  error?: string
}

/** 子进程用例（失败路径 os._exit(1)）的成品：真实退出码 + 原始 stdout。 */
interface ExecResult {
  ok: boolean
  exit: number
  stdout: string
  stderr: string
}

type CaseMode = 'probe' | 'exec'

interface StagedCase {
  name: string
  mode: CaseMode
  /** 该用例的临时目录（normalize 用它把绝对路径换回 {{OUT}}）。 */
  dir: string
  probe?: ProbeResult
  exec?: ExecResult
}

const fixture = JSON.parse(
  fs.readFileSync(pkgPath('tests', 'fixtures', 'render-prelude-legacy.json'), 'utf8'),
) as { version: number; source: string; cases: LegacyCase[] }

const BATCH_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-equiv-'))
const BATCH_FILE = path.join(BATCH_ROOT, 'batch.json')
const PARTIAL_FILE = path.join(BATCH_ROOT, 'partial.json')
const staged = new Map<string, StagedCase>()
const queue: Array<{ name: string; mode: CaseMode; prelude: string; spec: string }> = []
const invalidThrown = new Map<string, unknown>()
let prepared = false
let batchDone = false
let batchError: Error | null = null

afterAll(() => {
  fs.rmSync(BATCH_ROOT, { recursive: true, force: true })
})

function recordFor(params: Record<string, unknown>, id: string): JobRecord {
  return {
    id,
    kind: 'render',
    params,
    state: 'running',
    priority: 0,
    slot: 'gpu',
    owner: { hostId: 'h', dshSessionId: 'd', agentId: 'a' },
    createdAt: 1,
    updatedAt: 1,
    assignedAt: 1,
    startedAt: 1,
    finishedAt: null,
    pid: null,
    decision: null,
    result: null,
    artifacts: [],
    logs: { stdout: '', stderr: '' },
    error: null,
    events: [],
  }
}

/** 把 fixture 的 {{OUT}} 换成当前临时目录（params 里字符串都要替换）。 */
function substitute(params: Record<string, unknown>, dir: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params))
    out[key] = typeof value === 'string' ? value.split('{{OUT}}').join(dir) : (value as unknown)
  return out
}

function normalize(value: unknown, dir: string): unknown {
  // 路径分隔符按平台归一：fixture 在 Windows 抓取，CI 在 Linux 跑，比较的是语义不是分隔符。
  if (typeof value === 'string')
    return value.split(dir).join('{{OUT}}').split(String.fromCharCode(92)).join('/')
  if (Array.isArray(value)) return value.map((item) => normalize(item, dir))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, normalize(v, dir)]),
    )
  return value
}

/** 与 fixture 的差异（空数组 = 等价）。mutation 用例直接断言它非空。 */
function differences(item: LegacyCase, probe: ProbeResult, dir: string): string[] {
  const problems: string[] = []
  if (probe.ok !== item.ok) problems.push('ok: ' + probe.ok + ' != ' + item.ok)
  if (probe.exit !== item.exit) problems.push('exit: ' + probe.exit + ' != ' + item.exit)
  if (JSON.stringify(normalize(probe.state, dir)) !== JSON.stringify(normalize(item.state, dir)))
    problems.push('state drift: ' + JSON.stringify(normalize(probe.state, dir)))
  // 19b 给 applied 追加了 ok/field/failures/resolution/format/output/camera；
  // 这里只比对旧回执里出现过的字段（旧字段必须逐字不变，新字段由 fail-closed 单测覆盖）。
  const legacyReceipt = item.receipt
    ? Object.fromEntries(
        Object.keys(item.receipt).map((key) => [
          key,
          (probe.receipt as Record<string, unknown> | null)?.[key] ?? null,
        ]),
      )
    : null
  if (
    JSON.stringify(normalize(legacyReceipt, dir)) !== JSON.stringify(normalize(item.receipt, dir))
  )
    problems.push('receipt drift: ' + JSON.stringify(normalize(legacyReceipt, dir)))
  if (
    item.ok === false &&
    item.errorKind &&
    String(probe.error || '').split(':')[0] !== item.errorKind
  )
    problems.push('error kind drift: ' + String(probe.error || ''))
  return problems
}

function fixtureCase(name: string): LegacyCase {
  const item = fixture.cases.find((entry) => entry.name === name)
  if (!item) throw new Error('fixture 缺少用例：' + name)
  return item
}

/** 把一段前导落到批量队列里（同一目录可复用，mutation 的基线与变异就共用）。 */
function stage(
  name: string,
  mode: CaseMode,
  prelude: string,
  spec: Record<string, unknown>,
  dir = path.join(BATCH_ROOT, name),
): StagedCase {
  fs.mkdirSync(dir, { recursive: true })
  // 文件名带用例名：mutation 的基线与变异共用一个目录，但不能互相覆盖前导文件。
  const preludePath = path.join(dir, 'prelude-' + name + (mode === 'exec' ? '-exit.py' : '.py'))
  fs.writeFileSync(preludePath, prelude)
  const specPath = path.join(dir, 'spec-' + name + (mode === 'exec' ? '-exit.json' : '.json'))
  fs.writeFileSync(specPath, JSON.stringify(spec))
  queue.push({ name, mode, prelude: preludePath, spec: specPath })
  const slot: StagedCase = { name, mode, dir }
  staged.set(name, slot)
  return slot
}

const MUTATION_CHECKS: Array<{
  name: string
  mutate: (config: RenderConfig) => RenderConfig
}> = [
  {
    name: 'cycles-cpu-full',
    mutate: (config) => ({
      ...config,
      samples: config.samples === null ? 1 : config.samples - 1,
    }),
  },
  {
    name: 'output-file-no-hash',
    mutate: (config) => ({
      ...config,
      output:
        config.output && config.output.endsWith(path.sep)
          ? config.output.slice(0, -path.sep.length)
          : (config.output ?? '') + path.sep,
    }),
  },
]

/** 所有 fixture 用例（含两条 mutation 的基线与变异）一次性备好。 */
function prepareCases(): void {
  for (const item of fixture.cases) {
    const changed = CHANGED_IN_19B[item.name]
    const dir = path.join(BATCH_ROOT, item.name)
    fs.mkdirSync(dir, { recursive: true })
    const blend = path.join(dir, 'scene.blend')
    fs.writeFileSync(blend, 'x')
    const params = substitute(item.params, dir)
    params.file = blend
    params.outdir = path.join(dir, 'outdir')
    if (changed === 'invalid') {
      let thrown: unknown
      try {
        buildJobArgs(recordFor(params, 'job-' + item.name), dir)
      } catch (error) {
        thrown = error
      }
      invalidThrown.set(item.name, thrown)
      continue
    }
    const built = buildJobArgs(recordFor(params, 'job-' + item.name), dir)
    const prelude = built.args[built.args.indexOf('--python-expr') + 1]
    if (!item.ok || changed === 'apply_failed') stage(item.name, 'exec', prelude, item.spec)
    else stage(item.name, 'probe', prelude, item.spec)
  }
  for (const check of MUTATION_CHECKS) {
    const item = fixtureCase(check.name)
    const dir = path.join(BATCH_ROOT, 'mut-' + check.name)
    const params = substitute(item.params, dir)
    const baseline = buildRenderConfig(params)
    stage('mut-' + check.name + '-baseline', 'probe', renderConfigPrelude(baseline), item.spec, dir)
    stage(
      'mut-' + check.name + '-mutated',
      'probe',
      renderConfigPrelude(check.mutate(baseline)),
      item.spec,
      dir,
    )
  }
}

/** 批量结果里逐案取结果；驱动半路挂掉时用 partial.json 说清跑到哪一步。 */
function collect(run: {
  stdout?: string | null
  stderr?: string | null
  status?: number | null
}): void {
  const line = (run.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()
  let payload: { cases?: Record<string, unknown> } | null = null
  if (line) {
    try {
      payload = JSON.parse(line) as { cases?: Record<string, unknown> }
    } catch {
      payload = null
    }
  }
  const fallback = (): Record<string, unknown> => {
    try {
      const parsed = JSON.parse(fs.readFileSync(PARTIAL_FILE, 'utf8')) as {
        cases?: Record<string, unknown>
      }
      return parsed.cases ?? {}
    } catch {
      return {}
    }
  }
  const cases = payload?.cases ?? fallback()
  for (const [name, value] of Object.entries(cases)) {
    const slot = staged.get(name)
    if (!slot) continue
    if (slot.mode === 'exec') slot.exec = value as ExecResult
    else slot.probe = value as ProbeResult
  }
  if (!payload)
    throw new Error(
      'prelude_probe --batch 无输出：exit=' +
        String(run.status) +
        ' ' +
        String(run.stderr || '') +
        ' 已完成用例=' +
        Object.keys(cases).join(','),
    )
  const missing = [...staged.values()]
    .filter((slot) => (slot.mode === 'exec' ? !slot.exec : !slot.probe))
    .map((slot) => slot.name)
  if (missing.length) throw new Error('prelude_probe --batch 少返回用例：' + missing.join(','))
}

function runBatch(): void {
  fs.writeFileSync(BATCH_FILE, JSON.stringify({ cases: queue, concurrency: 4 }))
  const run = spawnSync(PY, [PROBE, '--batch', BATCH_FILE, PARTIAL_FILE], {
    cwd: PKG_ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  collect(run)
}

function ensurePrepared(): void {
  if (prepared) return
  prepareCases()
  prepared = true
}

function stagedCase(name: string): StagedCase {
  ensurePrepared()
  if (!batchDone) {
    batchDone = true
    try {
      runBatch()
    } catch (error) {
      batchError = error as Error
    }
  }
  if (batchError) throw batchError
  const slot = staged.get(name)
  if (!slot) throw new Error('批量队列里没有用例：' + name)
  return slot
}

describe('#19 render prelude equivalence (legacy vs structured payload)', () => {
  it('fixture was captured from the legacy implementation and survived UTF-8 transport', () => {
    expect(fixture.version).toBe(1)
    expect(fixture.source).toContain('origin/main')
    expect(fixture.cases.length).toBeGreaterThanOrEqual(10)
    // Windows 管道默认代码页会把 → 写成替换字符；fixture 里不允许出现坏字节。
    expect(JSON.stringify(fixture)).not.toContain(String.fromCharCode(0xfffd))
  })

  for (const item of fixture.cases) {
    it('reproduces the legacy bpy settings and receipt: ' + item.name, () => {
      const changed = CHANGED_IN_19B[item.name]
      if (changed === 'invalid') {
        ensurePrepared()
        const thrown = invalidThrown.get(item.name)
        expect(thrown).toBeInstanceOf(RenderConfigError)
        expect((thrown as RenderConfigError).field).toBe('device')
        return
      }
      const slot = stagedCase(item.name)
      if (!item.ok || changed === 'apply_failed') {
        // 失败路径：19b 打印 DSH_RENDER_ERROR 后硬退出；比较退出码与结构化标记。
        const probe = slot.exec as ExecResult
        expect(probe.exit).toBe(1)
        expect(probe.stdout).toContain('DSH_RENDER_ERROR ')
        expect(probe.stdout).toContain(
          changed === 'apply_failed' ? '"field": "camera"' : '"field": "engine"',
        )
        return
      }
      expect(differences(item, slot.probe as ProbeResult, slot.dir)).toEqual([])
    })
  }

  it('pins the output naming for an explicit media filename (issue #90)', () => {
    // 旧实现：output 既无 # 也无尾斜杠 → 补 path.sep，把 final_cycles.png 当目录（#90 现场）。
    // 现在：常见媒体扩展名按文件路径处理；fixture 的 legacyFilepath 保留了旧实现的抓取值。
    const item = fixtureCase('output-file-no-hash')
    expect(item.changedIn).toBe('issue-90')
    expect(String(item.legacyFilepath).split(String.fromCharCode(92)).join('/')).toBe(
      '{{OUT}}/out/frame.png/',
    )
    expect(String(item.state.filepath).split(String.fromCharCode(92)).join('/')).toBe(
      '{{OUT}}/out/frame.png',
    )
    expect(item.receipt).not.toBe(null)
  })

  it('mutation self-check: changing samples or output by one bit must turn the comparison red', () => {
    for (const check of MUTATION_CHECKS) {
      const item = fixtureCase(check.name)
      const baseline = stagedCase('mut-' + check.name + '-baseline')
      // 不改：必须与 fixture 等价（证明这组参数/比较器本身是对的）。
      expect(
        differences(item, baseline.probe as ProbeResult, baseline.dir),
        check.name + ' 的基线对拍已经不成立',
      ).toEqual([])
      const mutated = stagedCase('mut-' + check.name + '-mutated')
      // 改一位：比较器必须报差异（否则对拍装置是「只证明跑通了」）。
      expect(
        differences(item, mutated.probe as ProbeResult, mutated.dir).length,
        check.name + ' 的变异没有被抓到',
      ).toBeGreaterThan(0)
    }
  })
})
