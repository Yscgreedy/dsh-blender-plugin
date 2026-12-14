import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { JobQueue } from '../../../runtime/core/queue/manager.js'
import { MemoryJobStore } from '../../../runtime/core/queue/store.js'
import { SpawnJobExecutor } from '../../../runtime/core/queue/spawn-executor.js'
import type { JobRecord } from '../../../runtime/core/queue/types.js'
import type { CallerIdentity } from '../../../runtime/core/sessions/types.js'
import {
  buildRenderConfig,
  parseRenderConfigError,
  renderConfigPrelude,
} from '../../../runtime/execution/render-config.js'
import { PKG_ROOT, pkgPath } from '../../helpers/pkg'

/**
 * issue #19（失败显性化阶段）验收：前置渲染参数失败时，作业必须 failed。
 *
 * 三层各断一次：
 *   1. 真执行生成的前导（子进程 + 伪 bpy）：退出码 1 + DSH_RENDER_ERROR 内容；
 *   2. 把同一段 stdout 回放给队列执行器（exit=0 的现场形态）：result.error 来自标记；
 *   3. 作业终态 failed（不是 completed），且 failures 结构化保留、rootCause 只是摘要。
 *
 * 本文件的两条真进程用例（引擎不兼容的失败路径、#90 的落盘文件名）合到**一次**
 * prelude_probe.py --batch：失败路径仍走子进程（os._exit(1) 不能带走探针），逐条断言不变。
 */
const main = (): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-1',
  agentId: 'agent-main',
  role: 'main',
})
const PY = process.env.PYTHON || 'python'
const PROBE = pkgPath('tests', 'helpers', 'prelude_probe.py')

interface FakeProcess {
  pid: number
  stdout: EventEmitter
  stderr: EventEmitter
  kill: () => void
  once: EventEmitter['once']
  on: EventEmitter['on']
  emit: EventEmitter['emit']
  removeListener: EventEmitter['removeListener']
}

function fakeChild(): FakeProcess {
  const child = new EventEmitter() as unknown as FakeProcess
  child.pid = 4242
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {}
  return child
}

function jobRecord(params: Record<string, unknown>): JobRecord {
  return {
    id: 'job-19b',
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

function executorWith(child: FakeProcess | null, tempRoot: string) {
  const spawnImpl = vi.fn(() => child) as unknown as (typeof import('node:child_process'))['spawn']
  return {
    spawnImpl,
    executor: new SpawnJobExecutor({ blenderExe: 'blender-test', tempRoot, spawnImpl }),
  }
}

function sceneFile(dir: string): string {
  const blend = path.join(dir, 'scene.blend')
  fs.writeFileSync(blend, 'x')
  return blend
}

const MARKER =
  'DSH_RENDER_ERROR {"ok":false,"code":"render_config_apply_failed","field":"resolution",' +
  '"failures":[{"field":"resolution","message":"resolution: TypeError: boom"}]}'

const BATCH_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-19b-batch-'))
const BATCH_FILE = path.join(BATCH_ROOT, 'batch.json')
const PARTIAL_FILE = path.join(BATCH_ROOT, 'partial.json')

interface ProbeResult {
  ok: boolean
  exit: number
  state: { filepath: string }
  receipt: { output: string; output_file: string; output_frame: number } | null
  error?: string
}
interface ExecResult {
  ok: boolean
  exit: number
  stdout: string
  stderr: string
}
type CaseMode = 'probe' | 'exec'

interface StagedCase {
  mode: CaseMode
  dir: string
  probe?: ProbeResult
  exec?: ExecResult
}

const staged = new Map<string, StagedCase>()
const queue: Array<{ name: string; mode: CaseMode; prelude: string; spec: string }> = []
let prepared = false
let batchDone = false
let batchError: Error | null = null

afterAll(() => {
  fs.rmSync(BATCH_ROOT, { recursive: true, force: true })
})

function stage(name: string, mode: CaseMode, prelude: string, spec: Record<string, unknown>): void {
  const dir = path.join(BATCH_ROOT, name)
  fs.mkdirSync(dir, { recursive: true })
  const preludePath = path.join(dir, mode === 'exec' ? 'prelude-exit.py' : 'prelude.py')
  fs.writeFileSync(preludePath, prelude)
  const specPath = path.join(dir, mode === 'exec' ? 'spec-exit.json' : 'spec.json')
  fs.writeFileSync(specPath, JSON.stringify(spec))
  queue.push({ name, mode, prelude: preludePath, spec: specPath })
  staged.set(name, { mode, dir })
}

function prepareCases(): void {
  // ① 真执行生成的前导：引擎不兼容（伪 bpy 只接受 CYCLES）→ 失败路径硬退出。
  const execDir = path.join(BATCH_ROOT, 'engine-incompatible')
  stage(
    'engine-incompatible',
    'exec',
    renderConfigPrelude(
      buildRenderConfig({ engine: 'BLENDER_EEVEE_NEXT', resolution: [8, 8], outdir: execDir }),
    ),
    { accepted_engines: ['CYCLES'] },
  )
  // ② #90：显式媒体文件名落到 render.filepath，回执给出实际落盘文件。
  const output = path.join(BATCH_ROOT, 'output-file', 'renders', 'final_cycles.png')
  stage(
    'output-file',
    'probe',
    renderConfigPrelude(buildRenderConfig({ output, frames: [3, 3] })),
    {},
  )
}

function parseLastJson(stdout: string): Record<string, unknown> | null {
  const line = (stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()
  if (!line) return null
  try {
    return JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
}

function runBatch(): void {
  fs.writeFileSync(BATCH_FILE, JSON.stringify({ cases: queue, concurrency: 4 }))
  const run = spawnSync(PY, [PROBE, '--batch', BATCH_FILE, PARTIAL_FILE], {
    cwd: PKG_ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  const payload = parseLastJson(run.stdout || '') as { cases?: Record<string, unknown> } | null
  let cases = payload?.cases ?? {}
  if (!payload) {
    try {
      cases =
        (JSON.parse(fs.readFileSync(PARTIAL_FILE, 'utf8')) as { cases?: Record<string, unknown> })
          .cases ?? {}
    } catch {
      cases = {}
    }
  }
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
  const missing = [...staged.entries()]
    .filter(([, slot]) => (slot.mode === 'exec' ? !slot.exec : !slot.probe))
    .map(([name]) => name)
  if (missing.length) throw new Error('prelude_probe --batch 少返回用例：' + missing.join(','))
}

function stagedCase(name: string): StagedCase {
  if (!prepared) {
    prepareCases()
    prepared = true
  }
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

describe('#19b render config failure is not a completed job', () => {
  it('真执行生成的前导：引擎不兼容 → exit 1 + DSH_RENDER_ERROR', () => {
    const probe = stagedCase('engine-incompatible').exec as ExecResult
    expect(probe.stdout, probe.stderr).toBeTruthy()
    expect(probe.exit).toBe(1)
    const marker = parseRenderConfigError(probe.stdout)
    expect(marker).toMatchObject({
      ok: false,
      code: 'render_config_apply_failed',
      field: 'engine',
    })
    expect(marker?.failures[0]?.message).toContain('BLENDER_EEVEE_NEXT')
    // DSH_RENDER 回执仍然打印（部分落地可见），失败标记在它之后。
    expect(probe.stdout).toContain('DSH_RENDER ')
  })

  it('exit=0 但带 DSH_RENDER_ERROR：作业结果用标记的错误码与结构化 failures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-19b-exec2-'))
    try {
      const child = fakeChild()
      const { executor } = executorWith(child, path.join(dir, 'tmp'))
      const handle = executor.start(jobRecord({ file: sceneFile(dir), resolution: [8, 8] }))
      child.stdout.emit(
        'data',
        Buffer.from('DSH_RENDER {"ok":false,"engine":"CYCLES"}\n' + MARKER + '\n'),
      )
      child.emit('close', 0, null)
      const result = await handle.done
      expect(result.exitCode).toBe(0)
      expect(result.error?.code).toBe('render_config_apply_failed')
      expect(result.error?.stage).toBe('render')
      expect(result.error?.evidence).toMatchObject({
        field: 'resolution',
        failures: [{ field: 'resolution', message: 'resolution: TypeError: boom' }],
      })
      // rootCause 只做摘要：完整 failures 只在 evidence 里。
      expect(result.error?.root_cause.length).toBeLessThanOrEqual(260)
      expect(result.error?.root_cause).toContain('resolution')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('作业终态是 failed；入参非法在起进程前就返回 render_config_invalid（不 spawn）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-19b-queue-'))
    try {
      const child = fakeChild()
      const { executor } = executorWith(child, path.join(dir, 'tmp'))
      const queue = new JobQueue({ executor, store: new MemoryJobStore() })
      const submitted = queue.submit(main(), { kind: 'render', file: sceneFile(dir) })
      child.stdout.emit('data', Buffer.from(MARKER + '\n'))
      child.emit('close', 0, null)
      await new Promise<void>((resolve) => setImmediate(resolve))
      const job = queue.status(submitted.id) as JobRecord
      expect(job.state).toBe('failed')
      expect(job.error?.code).toBe('render_config_apply_failed')

      const { executor: fresh, spawnImpl } = executorWith(null, path.join(dir, 'tmp2'))
      const bad = await fresh.start(jobRecord({ file: sceneFile(dir), resolution: [0, 8] })).done
      expect(spawnImpl).not.toHaveBeenCalled()
      expect(bad.error?.code).toBe('render_config_invalid')
      expect(bad.error?.stage).toBe('render')
      expect(bad.error?.evidence).toMatchObject({ field: 'resolution' })
      const tempRoot = path.join(dir, 'tmp2')
      expect(fs.existsSync(tempRoot) ? fs.readdirSync(tempRoot) : []).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * issue #90：显式媒体文件名（final_cycles.png）不再被当目录补尾分隔符。
 * 回执必须给出 **实际落盘文件**（Blender 的 render.frame_path，帧号/扩展名由它算），
 * 而不是让调用方从日志里猜。
 */
describe('#90 render output is a file, and the receipt names it', () => {
  it('显式 .png 原样落到 render.filepath，回执带 output / output_file / output_frame', () => {
    const slot = stagedCase('output-file')
    const probe = slot.probe as ProbeResult
    // 与原来「子进程必须吐出结果行」同义：批量里缺这一条就不往下断言。
    expect(probe, 'probe 没有返回用例结果').toBeTruthy()
    const output = path.join(slot.dir, 'renders', 'final_cycles.png')
    const sep = (value: string): string => value.split(String.fromCharCode(92)).join('/')
    // 落地方就是文件本身 —— 不是 "final_cycles.png/" 目录。
    expect(sep(probe.state.filepath)).toBe(sep(output))
    const receipt = probe.receipt as NonNullable<ProbeResult['receipt']>
    expect(sep(receipt.output)).toBe(sep(output))
    // 实际落盘文件：帧号插在扩展名前（Blender 的动画命名规则），由 frame_path 给出。
    expect(sep(receipt.output_file)).toBe(sep(output).replace(/\.png$/, '0003.png'))
    expect(receipt.output_frame).toBe(3)
  })
})
