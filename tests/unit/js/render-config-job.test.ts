import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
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
import { pkgPath } from '../../helpers/pkg'

/**
 * issue #19（失败显性化阶段）验收：前置渲染参数失败时，作业必须 failed。
 *
 * 三层各断一次：
 *   1. 真执行生成的前导（子进程 + 伪 bpy）：退出码 1 + DSH_RENDER_ERROR 内容；
 *   2. 把同一段 stdout 回放给队列执行器（exit=0 的现场形态）：result.error 来自标记；
 *   3. 作业终态 failed（不是 completed），且 failures 结构化保留、rootCause 只是摘要。
 */
const main = (): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-1',
  agentId: 'agent-main',
  role: 'main',
})
const PY = process.env.PYTHON || 'python'
const EXEC_HELPER = pkgPath('tests', 'helpers', 'prelude_exec.py')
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

describe('#19b render config failure is not a completed job', () => {
  it('真执行生成的前导：引擎不兼容 → exit 1 + DSH_RENDER_ERROR', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-19b-exec-'))
    try {
      const params = { engine: 'BLENDER_EEVEE_NEXT', resolution: [8, 8], outdir: dir }
      const prelude = renderConfigPrelude(buildRenderConfig(params))
      const preludePath = path.join(dir, 'prelude.py')
      fs.writeFileSync(preludePath, prelude)
      const specPath = path.join(dir, 'spec.json')
      fs.writeFileSync(specPath, JSON.stringify({ accepted_engines: ['CYCLES'] }))
      const run = spawnSync(PY, [EXEC_HELPER, preludePath, specPath], {
        cwd: pkgPath(),
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
      const line = (run.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()
      expect(line, run.stderr).toBeTruthy()
      const probe = JSON.parse(line as string) as { exit: number; stdout: string }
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
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-90-output-'))
    try {
      const output = path.join(dir, 'renders', 'final_cycles.png')
      const prelude = renderConfigPrelude(buildRenderConfig({ output, frames: [3, 3] }))
      const preludePath = path.join(dir, 'prelude.py')
      fs.writeFileSync(preludePath, prelude)
      const specPath = path.join(dir, 'spec.json')
      fs.writeFileSync(specPath, '{}')
      const run = spawnSync(PY, [PROBE, preludePath, specPath], {
        cwd: pkgPath(),
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
      const line = (run.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()
      expect(line, run.stderr).toBeTruthy()
      const probe = JSON.parse(line as string) as {
        state: { filepath: string }
        receipt: { output: string; output_file: string; output_frame: number }
      }
      const sep = (value: string): string => value.split(String.fromCharCode(92)).join('/')
      // 落地方就是文件本身 —— 不是 "final_cycles.png/" 目录。
      expect(sep(probe.state.filepath)).toBe(sep(output))
      expect(sep(probe.receipt.output)).toBe(sep(output))
      // 实际落盘文件：帧号插在扩展名前（Blender 的动画命名规则），由 frame_path 给出。
      expect(sep(probe.receipt.output_file)).toBe(sep(output).replace(/\.png$/, '0003.png'))
      expect(probe.receipt.output_frame).toBe(3)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
