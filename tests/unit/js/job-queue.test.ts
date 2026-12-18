import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JobQueue, QueueError } from '../../../runtime/core/queue/manager.js'
import { MemoryJobStore, JsonJobStore } from '../../../runtime/core/queue/store.js'
import type {
  JobExecutor,
  JobHandle,
  JobRecord,
  JobStore,
} from '../../../runtime/core/queue/types.js'
import type { IncomingMessage } from 'node:http'
import { JobSurface } from '../../../runtime/core/queue/handler.js'
import { callerFromRequest } from '../../../runtime/http/caller.js'
import { SpawnJobExecutor } from '../../../runtime/core/queue/spawn-executor.js'
import { buildJobArgs } from '../../../runtime/core/queue/job-args.js'
import { CFG } from '../../../runtime/config.js'
import { resolveQueueSetting } from '../../../runtime/config-queue.js'
import { formatCollect, jobEnvelope, listRows } from '../../../src/tools/job/presenter.js'
import type { CallerIdentity, SessionRecord } from '../../../runtime/core/sessions/types.js'

const main = (over: Partial<CallerIdentity> = {}): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-1',
  agentId: 'agent-main',
  role: 'main',
  ...over,
})
const sub = (over: Partial<CallerIdentity> = {}): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-1',
  agentId: 'agent-sub',
  parentAgentId: 'agent-main',
  role: 'subagent',
  ...over,
})
const other = (): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-2',
  agentId: 'agent-other',
  role: 'main',
})

interface Start {
  job: JobRecord
  resolve: (r: Awaited<JobHandle['done']>) => void
  cancel: ReturnType<typeof vi.fn>
}

class FakeExecutor implements JobExecutor {
  starts: Start[] = []
  start(job: JobRecord): JobHandle {
    let resolve!: Start['resolve']
    const done = new Promise<Awaited<JobHandle['done']>>((r) => {
      resolve = r
    })
    const cancel = vi.fn()
    this.starts.push({ job, resolve, cancel })
    return { pid: 1000 + this.starts.length, done, cancel }
  }
  finish(index = 0, exitCode = 0): void {
    this.starts[index].resolve({ exitCode, signal: null, stdout: 'ok', stderr: '' })
  }
}

function setup(
  over: {
    capacity?: Record<string, number>
    reserved?: number
    store?: MemoryJobStore
    maxTerminalJobs?: number
    terminalTtlMs?: number
  } = {},
) {
  const executor = new FakeExecutor()
  const store = over.store || new MemoryJobStore()
  let id = 0
  const queue = new JobQueue({
    executor,
    store,
    capacity: over.capacity,
    reservedGpu: () => over.reserved || 0,
    id: () => 'job-' + ++id,
    now: () => 1000 + id,
    ...(over.maxTerminalJobs === undefined ? {} : { maxTerminalJobs: over.maxTerminalJobs }),
    ...(over.terminalTtlMs === undefined ? {} : { terminalTtlMs: over.terminalTtlMs }),
  })
  return { queue, executor, store }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('3.1 job queue', () => {
  it('submit returns one job id immediately and uses it for later operations', () => {
    const { queue, executor } = setup()
    const job = queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    expect(job.id).toMatch(/^job-/)
    expect(['queued', 'assigned', 'running']).toContain(job.state)
    expect(executor.starts).toHaveLength(1)
    expect(queue.status(job.id)?.id).toBe(job.id)
    expect(queue.list().map((j) => j.id)).toEqual([job.id])
  })

  it('records queue wait and runtime from distinct transitions on the queue clock', async () => {
    const executor = new FakeExecutor()
    const store = new MemoryJobStore()
    let now = 1000
    const queue = new JobQueue({ executor, store, capacity: { cpu: 1 }, now: () => now })
    const first = queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    expect(first.startedAt).toBe(1000)
    expect(first.events.find((event) => event.to === 'running')?.at).toBe(first.startedAt)

    now = 1050
    const second = queue.submit(main(), { kind: 'headless', script: 'print(2)' })
    expect(second.startedAt).toBeNull()
    now = 1600
    executor.finish(0)
    await queue.wait(main(), first.id, 1000)
    expect(queue.status(first.id)).toMatchObject({ finishedAt: 1600, result: { ms: 600 } })

    const secondRunning = queue.status(second.id)
    expect(secondRunning).toMatchObject({ createdAt: 1050, assignedAt: 1600, startedAt: 1600 })
    now = 1700
    executor.finish(1)
    await queue.wait(main(), second.id, 1000)
    const secondDone = queue.status(second.id)
    expect(secondDone).toMatchObject({ finishedAt: 1700, result: { ms: 100 } })
    expect(secondDone?.events.find((event) => event.to === 'completed')?.at).toBe(1700)
    expect(store.load().find((job) => job.id === second.id)).toMatchObject({
      startedAt: 1600,
      finishedAt: 1700,
      result: { ms: 100 },
    })

    now = 1800
    const third = queue.submit(main(), { kind: 'headless', script: 'print(3)' })
    now = 1750
    executor.finish(2)
    await queue.wait(main(), third.id, 1000)
    expect(queue.status(third.id)?.result?.ms).toBe(0)
  })

  it('rejects a render script and an unknown kind', () => {
    const { queue } = setup()
    expect(() => queue.submit(main(), { kind: 'render', script: 'print(1)' })).toThrow(QueueError)
    expect(() => queue.submit(main(), { kind: 'other' })).toThrow(QueueError)
  })

  it('does not oversell the GPU slot, while headless uses a CPU slot', async () => {
    const { queue, executor } = setup()
    const first = queue.submit(main(), { kind: 'render', file: 'a.blend', frames: '1' })
    const second = queue.submit(main(), { kind: 'render', file: 'b.blend', frames: '1' })
    const cpu = queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    expect(executor.starts).toHaveLength(2)
    expect(queue.status(first.id)?.state).toBe('running')
    expect(queue.status(second.id)?.state).toBe('queued')
    expect(queue.status(cpu.id)?.state).toBe('running')
    executor.finish(0)
    await Promise.resolve()
    expect(queue.status(second.id)?.state).toBe('running')
    expect(queue.perf().slots).toMatchObject({
      gpu: { used: 1, total: 1 },
      cpu: { used: 1, total: 2 },
    })
  })

  it('reports queued_ahead at submission and keeps it out of the persisted record', () => {
    const { queue } = setup()
    const first = queue.submit(main(), { kind: 'render', file: 'a.blend' })
    const second = queue.submit(main(), { kind: 'render', file: 'b.blend' })
    const third = queue.submit(main(), { kind: 'render', file: 'c.blend' })
    expect(first.queued_ahead).toBe(0)
    expect(second.queued_ahead).toBe(0)
    expect(third.queued_ahead).toBe(1)
    // 高优先级插队：它前面没有更高/更早的 queued 作业。
    const vip = queue.submit(main(), { kind: 'render', file: 'd.blend', priority: 10 })
    expect(vip.queued_ahead).toBe(0)
    expect(queue.status(third.id)).not.toHaveProperty('queued_ahead')
  })

  it('rejects a full pending queue with QUEUE_FULL instead of waiting', () => {
    const { queue } = setup({ capacity: { pending: 2 } })
    queue.submit(main(), { kind: 'render', file: 'a.blend' })
    queue.submit(main(), { kind: 'render', file: 'b.blend' })
    const t0 = performance.now()
    try {
      queue.submit(main(), { kind: 'render', file: 'c.blend' })
      throw new Error('expected queue full')
    } catch (e) {
      const elapsedMs = performance.now() - t0
      expect(e).toBeInstanceOf(QueueError)
      expect((e as QueueError).failure.code).toBe('queue_full')
      expect((e as QueueError).failure.evidence.limit).toBe(2)
      // 3.6：队列满的决策是立即返回，不等待队列空位（queue 预算 ≤3s，决策 ≤100ms）。
      expect(elapsedMs).toBeLessThan(100)
    }
  })

  it('records every transition and keeps terminal states immutable', async () => {
    const { queue, executor } = setup()
    const job = queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    executor.finish(0)
    await Promise.resolve()
    const done = queue.status(job.id)
    expect(done?.state).toBe('completed')
    expect(done?.events.map((e) => e.to)).toEqual(['queued', 'assigned', 'running', 'completed'])
    executor.starts[0].resolve({ exitCode: 7, signal: null, stdout: '', stderr: '' })
    expect(queue.status(job.id)?.state).toBe('completed')
  })

  it('marks a running job failed after a Gateway restart and never replays it', () => {
    const store = new MemoryJobStore()
    const first = setup({ store })
    const job = first.queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    expect(first.queue.status(job.id)?.state).toBe('running')
    const executor = new FakeExecutor()
    const second = new JobQueue({ executor, store, id: () => 'job-2' })
    const restored = second.status(job.id)
    expect(restored?.state).toBe('failed')
    expect(restored?.error?.code).toBe('gateway_restart')
    expect(restored?.events.map((e) => e.to)).toContain('failed')
    expect(executor.starts).toHaveLength(0)
  })

  it('cancels a running job once and keeps the canceled state', () => {
    const { queue, executor } = setup()
    const job = queue.submit(main(), { kind: 'render', file: 'a.blend' })
    const first = queue.cancel(main(), job.id)
    expect(first.canceled).toBe(true)
    expect(queue.status(job.id)?.state).toBe('canceled')
    expect(executor.starts[0].cancel).toHaveBeenCalledTimes(1)
    const again = queue.cancel(main(), job.id)
    expect(again.alreadyFinished).toBe(true)
    expect(queue.status(job.id)?.state).toBe('canceled')
  })

  it('restricts cancel to the owner, its parent, and the main agent', () => {
    const { queue } = setup()
    const job = queue.submit(sub(), { kind: 'render', file: 'a.blend' })
    expect(() => queue.cancel(other(), job.id)).toThrow(QueueError)
    expect(queue.status(job.id)?.state).not.toBe('canceled')
    expect(queue.cancel(main(), job.id).canceled).toBe(true)
  })

  it('explains quota and admits another owner instead of starving', () => {
    const { queue, executor } = setup({ capacity: { ownerQuota: 1 } })
    queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    const blocked = queue.submit(main(), { kind: 'headless', script: 'print(2)' })
    const otherJob = queue.submit(other(), { kind: 'headless', script: 'print(3)' })
    expect(queue.status(blocked.id)?.state).toBe('queued')
    expect(queue.status(blocked.id)?.decision?.reason).toBe('quota')
    expect(executor.starts.map((s) => s.job.id)).toContain(otherJob.id)
  })

  it('admits a higher priority job at the next slot boundary', async () => {
    const { queue, executor } = setup({ capacity: { gpu: 1, ownerQuota: 8 } })
    queue.submit(main(), { kind: 'render', file: 'running.blend' })
    const low = queue.submit(main(), { kind: 'render', file: 'low.blend', priority: 0 })
    const high = queue.submit(main(), { kind: 'render', file: 'high.blend', priority: 10 })
    expect(queue.status(low.id)?.state).toBe('queued')
    expect(queue.status(high.id)?.state).toBe('queued')
    executor.finish(0)
    await Promise.resolve()
    expect(queue.status(high.id)?.state).toBe('running')
    expect(queue.status(high.id)?.decision?.reason).toBe('priority')
    expect(queue.status(low.id)?.state).toBe('queued')
  })

  it('ties resource admission to a virtual-gui GPU reservation', () => {
    const { queue, executor } = setup({ reserved: 1 })
    const job = queue.submit(main(), { kind: 'render', file: 'a.blend' })
    expect(queue.status(job.id)?.state).toBe('queued')
    expect(queue.status(job.id)?.decision?.reason).toBe('virtual_gui')
    expect(executor.starts).toHaveLength(0)
  })

  it('times a bounded wait out without canceling the job', async () => {
    vi.useFakeTimers()
    const { queue } = setup()
    const job = queue.submit(main(), { kind: 'render', file: 'a.blend' })
    const pending = queue.wait(main(), job.id, 1000)
    await vi.advanceTimersByTimeAsync(1200)
    const result = await pending
    expect(result.waitTimedOut).toBe(true)
    expect(queue.status(job.id)?.state).toBe('running')
  })
})

describe('3.1 queue capacity is configuration, not a compile-time constant (Q-1/Q-2/Q-3)', () => {
  it('rejects the second job when pending is configured to 1', () => {
    const { queue } = setup({ capacity: { pending: 1 } })
    queue.submit(main(), { kind: 'render', file: 'a.blend' })
    try {
      queue.submit(main(), { kind: 'render', file: 'b.blend' })
      throw new Error('expected queue full')
    } catch (e) {
      expect(e).toBeInstanceOf(QueueError)
      const failure = (e as QueueError).failure
      expect(failure.code).toBe('queue_full')
      expect(failure.evidence.limit).toBe(1)
      expect(failure.evidence.pending).toBe(1)
    }
  })

  it('runs two renders at once when gpu is configured to 2', () => {
    const { queue, executor } = setup({ capacity: { gpu: 2 } })
    const a = queue.submit(main(), { kind: 'render', file: 'a.blend' })
    const b = queue.submit(main(), { kind: 'render', file: 'b.blend' })
    expect(executor.starts).toHaveLength(2)
    expect(queue.status(a.id)?.state).toBe('running')
    expect(queue.status(b.id)?.state).toBe('running')
    expect(queue.perf().slots).toMatchObject({ gpu: { used: 2, total: 2 } })
    const third = queue.submit(main(), { kind: 'render', file: 'c.blend' })
    expect(queue.status(third.id)?.state).toBe('queued')
    expect(queue.status(third.id)?.decision?.reason).toBe('capacity')
  })

  it('bounds one owner with ownerQuota while other slots stay free', () => {
    const { queue, executor } = setup({ capacity: { ownerQuota: 2, cpu: 8 } })
    queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    queue.submit(main(), { kind: 'headless', script: 'print(2)' })
    const third = queue.submit(main(), { kind: 'headless', script: 'print(3)' })
    expect(executor.starts).toHaveLength(2)
    expect(queue.status(third.id)?.state).toBe('queued')
    expect(queue.status(third.id)?.decision?.reason).toBe('quota')
    expect(queue.perf().capacity).toMatchObject({ ownerQuota: 2, cpu: 8 })
  })

  it('reserves a GPU slot per live virtual-gui and says virtual_gui', () => {
    const { queue, executor } = setup({ capacity: { gpu: 2 }, reserved: 1 })
    const first = queue.submit(main(), { kind: 'render', file: 'a.blend' })
    const second = queue.submit(main(), { kind: 'render', file: 'b.blend' })
    expect(executor.starts).toHaveLength(1)
    expect(queue.status(first.id)?.state).toBe('running')
    expect(queue.status(second.id)?.state).toBe('queued')
    expect(queue.status(second.id)?.decision?.reason).toBe('virtual_gui')
    expect(queue.perf().slots).toMatchObject({ gpu: { used: 1, total: 2, reserved: 1 } })
  })

  it('points the queue_full fix at DSH_BLENDER_QUEUE_PENDING instead of a missing key', () => {
    const { queue } = setup({ capacity: { pending: 1 } })
    queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    let failure: QueueError | null = null
    try {
      queue.submit(main(), { kind: 'headless', script: 'print(2)' })
    } catch (e) {
      failure = e as QueueError
    }
    expect(failure).not.toBeNull()
    expect(failure!.failure.fix).toContain('DSH_BLENDER_QUEUE_PENDING')
    expect(failure!.failure.fix).not.toContain('documented pending limit')
    expect(failure!.failure.evidence).toMatchObject({ pending: 1, limit: 1 })
  })

  it('explains every queued row through explainWaiting, not only the head', () => {
    const { queue } = setup({ capacity: { gpu: 1 } })
    queue.submit(main(), { kind: 'render', file: 'running.blend' })
    const second = queue.submit(main(), { kind: 'render', file: 'second.blend' })
    const third = queue.submit(main(), { kind: 'render', file: 'third.blend' })
    // recordWaiting 只记队首；第三行以前在 status/list 里是 decision=null —— 看不出在等什么。
    const status = queue.status(third.id)
    expect(status?.state).toBe('queued')
    expect(status?.decision).toMatchObject({
      outcome: 'waiting',
      reason: 'capacity',
      detail: 'target slot is busy',
    })
    expect(queue.status(second.id)?.decision?.reason).toBe('capacity')
    const queued = queue.list().filter((job) => job.state === 'queued')
    expect(queued).toHaveLength(2)
    expect(queued.every((job) => job.decision?.detail === 'target slot is busy')).toBe(true)
    // 派生视图只读：不落盘、不改事件链。
    expect(queue.status(third.id)?.events.map((e) => e.to)).toEqual(['queued'])
  })

  it('keeps the documented defaults and lets env win over the config file', () => {
    expect(CFG.features.queue).toEqual({ gpu: 1, cpu: 2, pending: 64, ownerQuota: 8 })
    const envName = 'DSH_BLENDER_QUEUE_GPU'
    expect(resolveQueueSetting({ envName, envValue: '3', fileValue: 9, fallback: 1 })).toEqual({
      value: 3,
      source: 'env:DSH_BLENDER_QUEUE_GPU',
    })
    expect(
      resolveQueueSetting({
        envName,
        envValue: undefined,
        fileValue: 9,
        fallback: 1,
        fileFrom: 'x.json',
      }),
    ).toEqual({ value: 9, source: 'file:x.json' })
    expect(resolveQueueSetting({ envName, envValue: '', fileValue: 9, fallback: 1 })).toEqual({
      value: 9,
      source: 'file:config',
    })
    expect(resolveQueueSetting({ envName, envValue: undefined, fallback: 1 })).toEqual({
      value: 1,
      source: 'default',
    })
  })

  it('falls back to the default for invalid values and says invalid in the source', () => {
    const envName = 'DSH_BLENDER_QUEUE_PENDING'
    expect(resolveQueueSetting({ envName, envValue: 'nope', fallback: 64 })).toEqual({
      value: 64,
      source: 'invalid:env:DSH_BLENDER_QUEUE_PENDING',
    })
    expect(resolveQueueSetting({ envName, envValue: '0', fallback: 64 })).toEqual({
      value: 64,
      source: 'invalid:env:DSH_BLENDER_QUEUE_PENDING',
    })
    expect(
      resolveQueueSetting({
        envName,
        envValue: undefined,
        fileValue: -2,
        fallback: 64,
        fileFrom: 'x.json',
      }),
    ).toEqual({ value: 64, source: 'invalid:file:x.json' })
    // 画面上的整数语义：小数向下取整，避免 2.7 变成 3 个 slot。
    expect(resolveQueueSetting({ envName, envValue: '2.7', fallback: 64 }).value).toBe(2)
  })
})

describe('3.1 gateway wiring reads capacity from configuration (Q-1/Q-2)', () => {
  it('passes features.queue to JobQueue and reserves a GPU slot per virtual-gui', async () => {
    process.env.DSH_BLENDER_QUEUE_GPU = '3'
    vi.resetModules()
    try {
      const { createGatewayApp } = await import('../../../runtime/gateway/app.js')
      const app = createGatewayApp({ port: 0 })
      try {
        // 构造点真的把配置传下去了（不是 DEFAULT_CAPACITY 的巧合：gpu 来自 env=3）。
        // perf() 是 Record<string, unknown>，用 toMatchObject 一次断言四个键，不拿 any 吞边界。
        expect(app.jobQueue.perf()).toMatchObject({
          capacity: { gpu: 3, cpu: 2, pending: 64, ownerQuota: 8 },
        })
        // reservedGpu 接的是 registry 的 virtual-gui 计数：默认实现会恒为 0。
        const virtual: SessionRecord = {
          id: 'virtual-gui:v1',
          kind: 'virtual-gui',
          instanceId: 'v1',
          status: 'ready',
          owner: null,
          agents: new Map(),
          grants: new Map(),
          paused: false,
          pausedAt: null,
          activePy: null,
          humanEdits: new Map(),
          humanModifiedAt: null,
          humanLocks: new Map(),
          humanObserved: new Map(),
          display: null,
          provider: null,
          createdAt: 1,
          lastActivityAt: 1,
        }
        app.sessionRegistry.addSession(virtual)
        expect(app.jobQueue.perf().slots).toMatchObject({ gpu: { reserved: 1, total: 3 } })
      } finally {
        app.close()
      }
    } finally {
      delete process.env.DSH_BLENDER_QUEUE_GPU
      vi.resetModules()
    }
  })
})

describe('3.1 wait timeout says still_running and list rows carry decision detail (Q-4)', () => {
  it('marks a timed-out wait on a live job with still_running', async () => {
    vi.useFakeTimers()
    const { queue } = setup()
    const job = queue.submit(main(), { kind: 'render', file: 'a.blend' })
    const pending = queue.wait(main(), job.id, 1000)
    await vi.advanceTimersByTimeAsync(1200)
    const result = await pending
    expect(result.waitTimedOut).toBe(true)
    expect(result.still_running).toBe(true)
    expect(typeof result.waitedMs).toBe('number')
    expect((result.job as JobRecord).state).toBe('running')
  })

  it('omits still_running when the job already reached a terminal state', async () => {
    const { queue, executor } = setup()
    const job = queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    executor.finish(0)
    await Promise.resolve()
    const result = await queue.wait(main(), job.id, 1000)
    expect(result.waitTimedOut).toBe(false)
    expect(result).not.toHaveProperty('still_running')
    expect((result.job as JobRecord).state).toBe('completed')
  })

  it('keeps still_running true for a job that never started', async () => {
    vi.useFakeTimers()
    const { queue } = setup({ reserved: 1 })
    const job = queue.submit(main(), { kind: 'render', file: 'a.blend' })
    const pending = queue.wait(main(), job.id, 1000)
    await vi.advanceTimersByTimeAsync(1200)
    const result = await pending
    expect(result.waitTimedOut).toBe(true)
    // "还没开始" 也是 still_running：超时不是失败，作业仍在队列里等槽位。
    expect(result.still_running).toBe(true)
    const snapshot = result.job as JobRecord
    expect(snapshot.state).toBe('queued')
    expect(snapshot.decision?.reason).toBe('virtual_gui')
  })

  it('exposes decision.detail in the blender_run list rows', () => {
    const rows = listRows([
      {
        id: 'job-1',
        kind: 'render',
        state: 'queued',
        decision: { outcome: 'waiting', reason: 'capacity', detail: 'target slot is busy' },
      },
      { id: 'job-2', kind: 'render', state: 'running', decision: null },
    ])
    expect(rows[0].decision).toEqual({
      outcome: 'waiting',
      reason: 'capacity',
      detail: 'target slot is busy',
    })
    expect(rows[1].decision).toBeNull()
  })
})

describe('3.1 collect tail never cuts a line in half (T-1)', () => {
  // 固定宽度：任何"半行"都会让长度对不上，测试就能抓住按字符切的行为。
  const WIDTH = 96
  const lines: string[] = []
  for (let i = 0; i < 100_000; i++)
    lines.push('STK_JSON ' + String(i).padStart(8, '0') + ' ' + 'x'.repeat(WIDTH - 18))
  const bigLog = lines.join('\n') + '\n'

  function collectText(logText: string, tail: number): string {
    const store = new MemoryJobStore()
    store.save([
      {
        id: 'job-big',
        kind: 'headless',
        params: { kind: 'headless' },
        state: 'completed',
        priority: 0,
        slot: 'cpu',
        owner: { hostId: 'host-a', dshSessionId: 'dsh-1', agentId: 'agent-main' },
        createdAt: 1,
        updatedAt: 2,
        assignedAt: 1,
        startedAt: 1,
        finishedAt: 2,
        pid: null,
        decision: null,
        result: { exitCode: 0, signal: null, ms: 1 },
        artifacts: [],
        logs: { stdout: logText, stderr: '' },
        error: null,
        events: [],
      } satisfies JobRecord,
    ])
    const { queue } = setup({ store })
    const out = queue.collect(main(), 'job-big', tail)
    return String((out.job as JobRecord).logs.stdout)
  }

  it('keeps every returned line intact and ends on the real last line', () => {
    const out = collectText(bigLog, 2000)
    expect(out.length).toBeLessThanOrEqual(2000)
    expect(out.endsWith('\n')).toBe(true)
    const returned = out.split('\n').filter(Boolean)
    expect(returned.length).toBeGreaterThan(5)
    for (const line of returned) expect(line).toHaveLength(WIDTH)
    expect(returned[returned.length - 1]).toBe(lines[lines.length - 1])
  })

  it('drops the half line at the window start and keeps a clean boundary', () => {
    // 窗口起点正落在换行后 → 首行本来就完整，不该被丢掉。
    expect(collectText('aaa\nbbb\nccc\n', 8)).toBe('bbb\nccc\n')
    // 起点落在行中间 → 丢掉那半行，从下一个换行之后开始。
    expect(collectText('aaa\nbbb\nccc\n', 7)).toBe('ccc\n')
  })

  it('keeps the old character slice when the text has no newline at all', () => {
    const single = 'x'.repeat(9000)
    expect(collectText(single, 100)).toBe(single.slice(-100))
  })
})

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

function jobRecord(kind: 'render' | 'headless', params: Record<string, unknown>): JobRecord {
  return {
    id: 'job-t2',
    kind,
    params,
    state: 'running',
    priority: 0,
    slot: kind === 'render' ? 'gpu' : 'cpu',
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

function executorWith(child: FakeProcess, tempRoot: string): SpawnJobExecutor {
  return new SpawnJobExecutor({
    blenderExe: 'blender-test',
    tempRoot,
    spawnImpl: (() => child) as unknown as (typeof import('node:child_process'))['spawn'],
  })
}

function scriptMapOf(provenance: Record<string, unknown> | undefined): Record<string, unknown> {
  return (provenance?.script_map || {}) as Record<string, unknown>
}

describe('headless output attribution (#156)', () => {
  it('separates observations from owned artifacts in overlapping same-workspace jobs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-job-observations-'))
    try {
      const a = fakeChild()
      const b = fakeChild()
      const outdir = path.join(dir, 'outputs')
      const aFile = path.join(outdir, 'a-ready.txt')
      const bFile = path.join(outdir, 'b-finished.txt')
      const args = { script: 'pass', outdir }
      const first = executorWith(a, dir).start(jobRecord('headless', args))
      fs.writeFileSync(aFile, 'first job started')
      const second = executorWith(b, dir).start(jobRecord('headless', args))
      fs.writeFileSync(bFile, 'second job finished')
      const now = new Date(Date.now() + 1000)
      fs.utimesSync(aFile, now, now)
      fs.utimesSync(bFile, now, now)
      b.emit('close', 0, null)
      a.emit('close', 0, null)
      for (const handle of [first, second]) {
        const result = await handle.done
        expect(result.artifacts).toEqual([])
        expect(result.observedOutputs?.sort()).toEqual([aFile, bFile])
        const job = { ...jobRecord('headless', args), ...result, state: 'completed' }
        expect(jobEnvelope('collect', job).observed_outputs).toEqual([aFile, bFile])
        expect(formatCollect(job)).toContain('observed_outputs（目录观察，未验证归属）')
        expect(formatCollect(job)).not.toMatch(/^artifacts /m)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    [1, null],
    [null, 'SIGTERM'],
  ])(
    'does not report observed outputs after a failed or terminated process (%s, %s)',
    async (exitCode, signal) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-job-unfinished-'))
      try {
        const child = fakeChild()
        const outdir = path.join(dir, 'outputs')
        const handle = executorWith(child, dir).start(
          jobRecord('headless', { script: 'pass', outdir }),
        )
        const otherFile = path.join(outdir, 'existing.txt')
        fs.writeFileSync(otherFile, 'not this job')
        const now = new Date(Date.now() + 1000)
        fs.utimesSync(otherFile, now, now)
        child.emit('close', exitCode, signal)
        expect(await handle.done).toMatchObject({ artifacts: [], observedOutputs: [] })
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

describe('3.1 headless script_map points tracebacks at the source file (T-2)', () => {
  it('maps the temp job.py back to the caller script_file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-t2-src-'))
    const source = path.join(dir, 'user_script.py')
    fs.writeFileSync(source, 'print("hi")\n', 'utf8')
    const child = fakeChild()
    const executor = executorWith(child, path.join(dir, 'tmp'))
    const handle = executor.start(jobRecord('headless', { script_file: source }))
    child.stdout.emit('data', Buffer.from('HEADLESS {"ok":true}\n'))
    child.emit('close', 0, null)
    const result = await handle.done
    const map = scriptMapOf(result.provenance)
    expect(map.source_path).toBe(source)
    expect(String(map.temp_path)).toMatch(/dsh-job-.+job\.py$/)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('stays absent for an inline script, a render, and carries through collect', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-t2-inline-'))
    const inlineChild = fakeChild()
    const inline = executorWith(inlineChild, path.join(dir, 'tmp'))
    const inlineHandle = inline.start(jobRecord('headless', { script: 'print(1)' }))
    inlineChild.stdout.emit('data', Buffer.from('HEADLESS {"ok":true}\n'))
    inlineChild.emit('close', 0, null)
    expect((await inlineHandle.done).provenance?.script_map).toBeUndefined()

    const blend = path.join(dir, 'a.blend')
    fs.writeFileSync(blend, 'x')
    const renderChild = fakeChild()
    const render = executorWith(renderChild, path.join(dir, 'tmp'))
    const renderHandle = render.start(
      jobRecord('render', { file: blend, resolution: [8, 8], frames: [1, 1] }),
    )
    renderChild.stdout.emit('data', Buffer.from('DSH_RENDER {"device":"cpu"}\n'))
    renderChild.emit('close', 0, null)
    expect((await renderHandle.done).provenance?.script_map).toBeUndefined()

    // 队列层把 provenance 原样留在 collect 回执的 job.result 里。
    const source = path.join(dir, 'queued.py')
    fs.writeFileSync(source, 'print("queued")\n', 'utf8')
    const queueChild = fakeChild()
    const queue = new JobQueue({
      executor: executorWith(queueChild, path.join(dir, 'tmp-queue')),
      store: new MemoryJobStore(),
    })
    const submitted = queue.submit(main(), { kind: 'headless', script_file: source })
    queueChild.stdout.emit('data', Buffer.from('HEADLESS {"ok":true}\n'))
    queueChild.emit('close', 0, null)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const collected = queue.collect(main(), submitted.id, 4000)
    const job = collected.job as JobRecord
    expect(scriptMapOf(job.result?.provenance).source_path).toBe(source)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('3.1 render pre_script runs before the prelude (Q-5)', () => {
  const PRE = 'PRE_SECRET = 1\nprint("PRE_SECRET", PRE)'

  it('accepts pre_script on render and keeps rejecting script / script_file', () => {
    const { queue } = setup()
    const job = queue.submit(main(), { kind: 'render', pre_script: PRE })
    expect(job.params.pre_script).toBe(PRE)
    expect(() => queue.submit(main(), { kind: 'render', script: 'print(1)' })).toThrow(QueueError)
    try {
      queue.submit(main(), { kind: 'render', script_file: 'x.py' })
      throw new Error('expected queue_render_script')
    } catch (e) {
      expect(e).toBeInstanceOf(QueueError)
      const failure = (e as QueueError).failure
      expect(failure.code).toBe('queue_render_script')
      // 文案要把唯一放行的钩子说清，否则调用方只知道"被拒"。
      expect(failure.fix).toContain('pre_script')
    }
  })

  it('puts -P <tmp>/pre.py before --python-expr and keeps args untouched without it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pre-'))
    const blend = path.join(dir, 'scene.blend')
    fs.writeFileSync(blend, 'x')
    const base = { file: blend, resolution: [16, 16], frames: [1, 1] }

    const built = buildJobArgs(jobRecord('render', { ...base, pre_script: PRE }), dir)
    // 顺序：-b --factory-startup --python-exit-code 1 -P pre.py --python-expr <prelude>：
    // pre_script 在 prelude **之前**；--python-exit-code 让前置脚本异常变成非零退出（#19b）。
    expect(built.args[1]).toBe('-b')
    expect(built.args[2]).toBe('--factory-startup')
    expect(built.args[3]).toBe('--python-exit-code')
    expect(built.args[4]).toBe('1')
    expect(built.args[5]).toBe('-P')
    expect(String(built.args[6]).endsWith('pre.py')).toBe(true)
    expect(built.args[7]).toBe('--python-expr')
    // 内容只落临时文件，不进 argv / argsTail（回执里也就没有脚本正文）。
    expect(fs.readdirSync(dir)).toContain('pre.py')
    expect(fs.readFileSync(path.join(dir, 'pre.py'), 'utf8')).toContain('PRE_SECRET')
    expect(built.args.join(' ')).not.toContain('PRE_SECRET')
    expect(JSON.stringify(built.argsTail)).not.toContain('PRE_SECRET')

    const plain = buildJobArgs(jobRecord('render', base), dir)
    expect(plain.args).not.toContain('-P')
    expect(plain.args[1]).toBe('-b')
    expect(plain.args[2]).toBe('--factory-startup')
    expect(plain.args[plain.args.indexOf('--python-expr') - 1]).toBe('1')
    expect(plain.args.filter((a) => a === '--python-expr')).toHaveLength(1)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('never echoes the pre_script body into the job stdout', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pre-run-'))
    const blend = path.join(dir, 'scene.blend')
    fs.writeFileSync(blend, 'x')
    const child = fakeChild()
    const executor = executorWith(child, path.join(dir, 'tmp'))
    const handle = executor.start(
      jobRecord('render', {
        file: blend,
        resolution: [8, 8],
        frames: [1, 1],
        pre_script: PRE,
      }),
    )
    child.stdout.emit('data', Buffer.from('DSH_RENDER {"device":"cpu"}\n'))
    child.emit('close', 0, null)
    const result = await handle.done
    expect(result.stdout).not.toContain('PRE_SECRET')
    expect(JSON.stringify(result.provenance)).not.toContain('PRE_SECRET')
    // 作业结束临时目录被删：pre.py 不留在盘上。
    const tempRoot = path.join(dir, 'tmp')
    expect(fs.readdirSync(tempRoot)).toEqual([])
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('3.1 internal queue surface', () => {
  it('covers render and headless submission through one handler', async () => {
    vi.useFakeTimers()
    const { queue } = setup()
    const surface = new JobSurface(queue)
    const render = await surface.handle(main(), {
      op: 'submit',
      kind: 'render',
      file: 'scene.blend',
    })
    const headless = await surface.handle(main(), {
      op: 'submit',
      kind: 'headless',
      script: 'print(1)',
    })
    expect(render.ok).toBe(true)
    expect(headless.ok).toBe(true)
    const list = await surface.handle(main(), { op: 'list' })
    expect((list.jobs as JobRecord[]).map((j) => j.kind).sort()).toEqual(['headless', 'render'])
    const perf = await surface.handle(main(), { op: 'perf' })
    expect(perf.perf).toMatchObject({ capacity: { gpu: 1, cpu: 2, pending: 64 } })
  })

  it('returns a structured ownership failure instead of throwing', async () => {
    const { queue } = setup()
    const surface = new JobSurface(queue)
    const job = queue.submit(sub(), { kind: 'render', file: 'scene.blend' })
    const denied = await surface.handle(other(), { op: 'cancel', id: job.id })
    expect(denied.ok).toBe(false)
    expect(denied.code).toBe('job_ownership_denied')
    expect(denied.stage).toBe('queue')
  })

  // 调用者收敛：队列面不再自带 caller 解析器。身份只来自 router 的那一个（runtime/http/caller.ts），
  // 缺头时它返回 null —— 不再伪造 unknown-host/unknown-session/unknown-agent。
  it('resolves caller identity fail-closed from the DSH headers', () => {
    const req = (headers: Record<string, string>): IncomingMessage =>
      ({ headers }) as unknown as IncomingMessage
    expect(
      callerFromRequest(
        req({
          'x-dsh-host-id': 'host-a',
          'x-dsh-session-id': 'dsh-1',
          'x-dsh-agent-id': 'agent-main',
          'x-dsh-agent-role': 'main',
        }),
      ),
    ).toEqual({ hostId: 'host-a', dshSessionId: 'dsh-1', agentId: 'agent-main', role: 'main' })
    // 缺任何一个身份头就没有调用方：不完整身份不能冒充 owner。
    expect(
      callerFromRequest(req({ 'x-dsh-host-id': 'host-a', 'x-dsh-session-id': 'dsh-1' })),
    ).toBeNull()
    expect(callerFromRequest(req({}))).toBeNull()
  })

  it('rejects an unknown op', async () => {
    const { queue } = setup()
    const result = await new JobSurface(queue).handle(main(), { op: 'nope' })
    expect(result.ok).toBe(false)
    expect(result.code).toBe('queue_unknown_op')
  })
})

describe('3.1 queue executor command shape', () => {
  // issue #19：render 前导只注入一个 JSON payload；这里把它解回来断言语义。
  const renderConfig = (args: string[]): Record<string, unknown> => {
    const expr = args[args.indexOf('--python-expr') + 1]
    const match = expr.match(/_dsh_render_config = _dsh_rcjson\.loads\((".*")\)/)
    if (!match) throw new Error('render prelude 没有结构化 payload：' + expr.slice(0, 200))
    return JSON.parse(JSON.parse(match[1]) as string) as Record<string, unknown>
  }
  const record = (kind: 'render' | 'headless', params: Record<string, unknown>): JobRecord => ({
    id: 'job-x',
    kind,
    params,
    state: 'running',
    priority: 0,
    slot: kind === 'render' ? 'gpu' : 'cpu',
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
  })

  it('render uses the fixed declarative entry and never a caller script', () => {
    // file= 的 .blend 现在起进程前就要存在（痛点2），fixture 必须是真的文件。
    const blend = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-render-')), 'scene.blend')
    fs.writeFileSync(blend, 'x')
    const { args } = buildJobArgs(
      record('render', { file: blend, resolution: [64, 64], frames: [1, 2] }),
      os.tmpdir(),
    )
    expect(args).toContain('--python-expr')
    expect(args).not.toContain('--python')
    expect(renderConfig(args).resolution).toEqual([64, 64])
    expect(args.slice(-5)).toEqual(['-s', '1', '-e', '2', '-a'])
  })

  it('render keeps engine/output/samples even when resolution is omitted (no line-order coupling)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-render-nores-'))
    const blend = path.join(dir, 'scene.blend')
    fs.writeFileSync(blend, 'x')
    const { args } = buildJobArgs(
      record('render', {
        file: blend,
        output: path.join(dir, 'out', 'frame_####.png'),
        engine: 'BLENDER_EEVEE_NEXT',
        samples: 8,
        frames: [1, 1],
      }),
      os.tmpdir(),
    )
    const expr = args[args.indexOf('--python-expr') + 1]
    // 反馈（手册章节探针）的根因是"逐行执行 + 顺序耦合"：省略 resolution 时 s 未定义，
    // 后面 engine/output 全不执行。现在字段各自落在一个结构化 payload 里，
    // 省略 resolution 不影响其它字段（别名回退/失败语义由 apply.py 的单测覆盖）。
    expect(renderConfig(args)).toMatchObject({
      engine: 'BLENDER_EEVEE_NEXT',
      resolution: null,
      samples: 8,
      output: path.join(dir, 'out', 'frame_####.png'),
    })
    expect(expr).toContain('"apply_render_config"](')
    expect(expr).not.toContain('s.render.')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('render with camera + frames previews an animation without a GUI session', () => {
    const blend = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-render-')), 'scene.blend')
    fs.writeFileSync(blend, 'x')
    const { args } = buildJobArgs(
      record('render', {
        file: blend,
        camera: 'Camera',
        frames: [3, 7],
        resolution: [160, 90],
        samples: 4,
      }),
      os.tmpdir(),
    )
    expect(renderConfig(args)).toMatchObject({
      camera: 'Camera',
      resolution: [160, 90],
      samples: 4,
    })
    expect(args.slice(-5)).toEqual(['-s', '3', '-e', '7', '-a'])
    expect(args).not.toContain('--python')
  })

  it('render without output writes under the writable workDir and collects that outdir', () => {
    const { args, outdir } = buildJobArgs(
      record('render', { resolution: [64, 64], frames: [1, 1] }),
      os.tmpdir(),
    )
    expect(outdir).toBeTruthy()
    expect(outdir!.includes(path.join('renders', 'job-x'))).toBe(true)
    expect(renderConfig(args).output).toBe(outdir!.endsWith('/') ? outdir : outdir + path.sep)
    expect(fs.existsSync(outdir!)).toBe(true)
    fs.rmSync(outdir!, { recursive: true, force: true })
  })

  it('render resolves the Blender // prefix against the .blend directory', () => {
    const blend = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-render-slash-')),
      'scene.blend',
    )
    fs.writeFileSync(blend, 'x')
    const { args, outdir } = buildJobArgs(
      record('render', { file: blend, output: '//render/f_####' }),
      os.tmpdir(),
    )
    const expected = path.join(path.dirname(blend), 'render', 'f_####')
    expect(outdir).toBe(path.dirname(expected))
    expect(fs.existsSync(outdir!)).toBe(true)
    // 反馈 8-1: #### stays a frame template (Blender expands it); no trailing separator.
    expect(renderConfig(args).output).toBe(expected)
    fs.rmSync(path.dirname(blend), { recursive: true, force: true })
  })

  it('render rejects // output without a file base with a path-aware message', () => {
    expect(() =>
      buildJobArgs(record('render', { output: '//render/f_####' }), os.tmpdir()),
    ).toThrow(/output 以 \/\/ 开头.*file/)
  })

  it('render injects the device/samples prelude and echoes DSH_RENDER', () => {
    const blend = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-render-dev-')),
      'scene.blend',
    )
    fs.writeFileSync(blend, 'x')
    const { args } = buildJobArgs(
      record('render', {
        file: blend,
        samples: 128,
        engine: 'CYCLES',
        device: 'gpu',
        compute_device_type: 'optix',
      }),
      os.tmpdir(),
    )
    const expr = args[args.indexOf('--python-expr') + 1]
    expect(renderConfig(args)).toMatchObject({
      engine: 'CYCLES',
      engine_requested: true,
      device: 'gpu',
      compute_device_type: 'OPTIX',
      samples: 128,
    })
    // 回执（DSH_RENDER）由 apply.py 打印；前导本身只带 payload + apply 调用。
    expect(expr).toContain('apply_render_config')
    // samples 由 Python 按实际 engine 落地，不在 JS 里写行
    expect(expr).not.toContain('s.cycles.samples=128')
    const inherit = buildJobArgs(record('render', { file: blend }), os.tmpdir())
    expect(renderConfig(inherit.args)).toMatchObject({ engine: null, engine_requested: false })
    fs.rmSync(path.dirname(blend), { recursive: true, force: true })
  })

  it('render with an explicit output collects artifacts from its parent directory', () => {
    const output = path.join(os.tmpdir(), 'dsh-render-out-' + process.pid, 'frame-')
    const { outdir } = buildJobArgs(record('render', { output }), os.tmpdir())
    expect(outdir).toBe(path.dirname(output))
    fs.rmSync(outdir!, { recursive: true, force: true })
  })

  it('issue #90: an explicit .png output is a file, so no same-name directory is created', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-render-file-'))
    try {
      const output = path.join(dir, 'renders', 'final_cycles.png')
      const built = buildJobArgs(record('render', { output, frames: [1, 1] }), dir)
      // 显式媒体文件名：config 不再补尾分隔符（旧实现会得到 "final_cycles.png/"）。
      expect(renderConfig(built.args).output).toBe(output)
      expect(built.outdir).toBe(path.join(dir, 'renders'))
      expect(fs.statSync(path.join(dir, 'renders')).isDirectory()).toBe(true)
      // 关键回归：没有把文件名当目录 mkdir 出来。
      expect(fs.existsSync(output)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('headless runs blender -b with a script file and no GUI session', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-args-'))
    const { args } = buildJobArgs(record('headless', { script: 'print("HEADLESS {}\\n")' }), dir)
    // 2026-11-17：headless argv 恒定带 '--' 分隔符（args/outdir 之后追加；脚本可靠地用
    // sys.argv.index("--") 取参数尾，与 GUI 的 headless 前导同一口径）。
    expect(args).toEqual([
      '-b',
      '--factory-startup',
      '--python-exit-code',
      '1',
      '--python',
      path.join(dir, 'job.py'),
      '--',
    ])
    expect(fs.readFileSync(path.join(dir, 'job.py'), 'utf8')).toContain('HEADLESS')
  })

  it('does not add Python flags to a file-only headless job', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-no-script-'))
    try {
      const file = path.join(dir, 'scene.blend')
      fs.writeFileSync(file, '')
      const { args } = buildJobArgs(record('headless', { file, factory_startup: false }), dir)
      expect(args.slice(1)).toEqual(['-b', '--'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('C-10: 用户 args 排在 -- 之后、outdir 之前（不再被目录名占第 0 位）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-argv-'))
    const built = buildJobArgs(
      record('headless', {
        script: 'print(1)',
        args: ['--flag', 'a b'],
        outdir: path.join(dir, 'out'),
      }),
      dir,
    )
    const sep = built.args.indexOf('--')
    expect(sep).toBeGreaterThan(0)
    const tail = built.args.slice(sep + 1)
    expect(tail[0]).toBe('--flag')
    expect(tail[1]).toBe('a b')
    expect(tail[tail.length - 1]).toBe(built.outdir)
  })

  it('C-13: list 支持 limit/offset/sinceMs，且默认不再一次吐全量', () => {
    const { queue } = setup()
    for (let i = 0; i < 5; i++)
      queue.submit(main(), { kind: 'headless', script: 'print(' + i + ')' })
    expect(queue.list({}).length).toBe(5)
    expect(queue.list({ limit: 2 }).length).toBe(2)
    const page2 = queue.list({ limit: 2, offset: 2 })
    expect(page2.length).toBe(2)
    expect(page2[0].id).not.toBe(queue.list({ limit: 1 })[0].id)
    expect(queue.list({ sinceMs: Date.now() + 60_000 })).toEqual([])
    expect(queue.list({ owner: 'dsh-other' })).toEqual([])
  })

  it('C-9: headless 默认带设备前导（device=auto），并接受 device/compute_device_type', () => {
    const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-dev-'))
    buildJobArgs(record('headless', { script: 'print(1)' }), autoDir)
    const autoCode = fs.readFileSync(path.join(autoDir, 'job.py'), 'utf8')
    expect(autoCode).toContain('_dsh_headless_device()')
    expect(autoCode).toContain('"device": "auto"')
    expect(autoCode).toContain('DSH_RENDER')
    expect(autoCode).toContain('prefs.get_devices()')

    const gpuDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-dev-'))
    buildJobArgs(
      record('headless', { script: 'print(1)', device: 'gpu', compute_device_type: 'optix' }),
      gpuDir,
    )
    const gpuCode = fs.readFileSync(path.join(gpuDir, 'job.py'), 'utf8')
    expect(gpuCode).toContain('"device": "gpu"')
    expect(gpuCode).toContain('"compute_device_type": "OPTIX"')

    const cpuDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-dev-'))
    buildJobArgs(record('headless', { script: 'print(1)', gpu: false }), cpuDir)
    expect(fs.readFileSync(path.join(cpuDir, 'job.py'), 'utf8')).toContain('"device": "cpu"')
  })

  it('attributes a missing Blender executable to stage spawn', async () => {
    const missing = path.join(os.tmpdir(), 'missing-blender-' + process.pid)
    const executor = new SpawnJobExecutor({ blenderExe: missing })
    const handle = executor.start(record('headless', { script: 'print(1)' }))
    const result = await handle.done
    expect(result.error?.code).toBe('blender_exe_missing')
    expect(result.error?.stage).toBe('spawn')
    expect(result.error?.evidence.blenderExe).toBe(missing)
  })
})

describe('3.1 job queue persistence', () => {
  it('quarantines a corrupt state file instead of failing the Gateway', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-'))
    const file = path.join(dir, 'queue.json')
    fs.writeFileSync(file, '{not json')
    const store = new JsonJobStore(file)
    expect(store.load()).toEqual([])
    expect(fs.readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(true)
  })

  it('round-trips jobs and reports a corrupt file without touching it silently', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-'))
    const file = path.join(dir, 'queue.json')
    const store = new JsonJobStore(file)
    const job = {
      id: 'job-1',
      kind: 'render',
      params: {},
      state: 'completed',
      priority: 0,
      slot: 'gpu',
      owner: { hostId: 'h', dshSessionId: 'd', agentId: 'a' },
      createdAt: 1,
      updatedAt: 2,
      assignedAt: 1,
      startedAt: 1,
      finishedAt: 2,
      pid: null,
      decision: null,
      result: { exitCode: 0, signal: null, ms: 1 },
      artifacts: ['out.png'],
      logs: { stdout: 'ok', stderr: '' },
      error: null,
      events: [],
    } satisfies JobRecord
    store.save([job])
    expect(store.load()).toHaveLength(1)
    expect(store.load()[0].artifacts).toEqual(['out.png'])

    store.save([
      { ...job, id: 'legacy-headless', kind: 'headless', slot: 'cpu' },
      { ...job, id: 'failed-headless', kind: 'headless', state: 'failed', slot: 'cpu' },
      {
        ...job,
        id: 'new-headless',
        kind: 'headless',
        artifacts: [],
        observedOutputs: ['seen.txt'],
      },
    ])
    const [oldHeadless, failedHeadless, newHeadless] = store.load()
    expect(oldHeadless).toMatchObject({ artifacts: [], observedOutputs: ['out.png'] })
    expect(failedHeadless.artifacts).toEqual([])
    expect(failedHeadless.observedOutputs).toBeUndefined()
    expect(newHeadless).toMatchObject({ artifacts: [], observedOutputs: ['seen.txt'] })
  })
})

// ---------------------------------------------------------------------------
// Issue #74 slice 1: terminal-job retention, no per-persist deep clone, and a
// non-blocking coalescing store.
// ---------------------------------------------------------------------------

/** A store that keeps the exact references it was handed (proves "no deep clone"). */
class RefRecordingStore implements JobStore {
  seeded: JobRecord[] = []
  calls: JobRecord[][] = []
  load(): JobRecord[] {
    return this.seeded
  }
  save(jobs: JobRecord[]): void {
    this.calls.push(jobs)
  }
}

/** An executor that never finishes: every admitted job stays active. */
class HangingExecutor implements JobExecutor {
  start(_job: JobRecord): JobHandle {
    return { pid: 4321, cancel: () => {}, done: new Promise(() => {}) }
  }
}

function row(id: string, state: JobRecord['state'], at: number | null): JobRecord {
  return {
    id,
    kind: 'headless',
    params: { kind: 'headless', script: 'print(1)' },
    state,
    priority: 0,
    slot: null,
    owner: { hostId: 'h', dshSessionId: 'd', agentId: 'a' },
    createdAt: at ?? 0,
    updatedAt: at ?? 0,
    assignedAt: null,
    startedAt: null,
    finishedAt: state === 'queued' || state === 'running' ? null : at,
    pid: null,
    decision: null,
    result: state === 'completed' ? { exitCode: 0, signal: null, ms: 1 } : null,
    artifacts: [],
    logs: { stdout: '', stderr: '' },
    error: null,
    events: [],
  }
}

const flushTick = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('3.1 queue retention (issue #74)', () => {
  it('caps restored terminal records and never evicts active work', () => {
    const store = new RefRecordingStore()
    store.seeded = [
      row('old-1', 'completed', 1_000),
      row('old-2', 'completed', 2_000),
      row('old-3', 'completed', 3_000),
      row('old-4', 'completed', 4_000),
      row('queued', 'queued', 500),
      row('restarted', 'running', 4_500),
    ]
    const queue = new JobQueue({
      executor: new HangingExecutor(),
      store,
      maxTerminalJobs: 2,
      now: () => 5_000,
    })
    // 'restarted' becomes a terminal failed(gateway_restart) row at now=5000, so it is
    // the newest terminal record; 'queued' stays active and is never a candidate.
    expect(
      queue
        .list({ limit: 50 })
        .map((job) => job.id)
        .sort(),
    ).toEqual(['old-4', 'queued', 'restarted'])
    // The trim is what gets persisted, not just what the reader sees.
    expect(
      store.calls
        .at(-1)
        ?.map((job) => job.id)
        .sort(),
    ).toEqual(['old-4', 'queued', 'restarted'])
  })

  it('drops terminal records past the retention TTL and keeps fresh ones', () => {
    const store = new RefRecordingStore()
    store.seeded = [
      row('stale', 'completed', 1_000),
      row('fresh', 'completed', 9_500),
      { ...row('no-finished-at', 'failed', 1_200), finishedAt: null },
    ]
    const queue = new JobQueue({
      executor: new HangingExecutor(),
      store,
      terminalTtlMs: 1_000,
      now: () => 10_000,
    })
    expect(queue.list({ limit: 50 }).map((job) => job.id)).toEqual(['fresh'])
  })

  it('evicts the oldest terminal record as soon as a newer job finishes', async () => {
    const { queue, executor } = setup({ maxTerminalJobs: 1 })
    for (const n of [1, 2, 3]) {
      const job = queue.submit(main(), { kind: 'headless', script: 'print(' + n + ')' })
      expect(job.id).toBe('job-' + n)
      executor.finish(n - 1)
      await flushTick()
      expect(queue.status(job.id)?.state).toBe('completed')
    }
    expect(queue.list({ limit: 50 }).map((job) => job.id)).toEqual(['job-3'])
  })

  it('hands persist() the live records instead of a per-job deep clone', () => {
    let n = 0
    const store = new RefRecordingStore()
    const queue = new JobQueue({
      executor: new HangingExecutor(),
      store,
      id: () => 'job-' + ++n,
      now: () => 1,
    })
    queue.submit(main(), { kind: 'headless', script: 'print(1)' })
    queue.submit(main(), { kind: 'headless', script: 'print(2)' })
    const calls = store.calls
    expect(calls.length).toBeGreaterThanOrEqual(2)
    // Same array instance and same job objects on every persist: the old code ran
    // JSON.parse(JSON.stringify(job)) for every row on every save.
    expect(calls.at(-1)).toBe(calls[0])
    expect(calls.at(-1)?.[0]).toBe(calls[0][0])
    expect(calls.at(-1)).toHaveLength(2)
  })

  it('JsonJobStore persists off the hot path, coalesces bursts and flushes synchronously', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-async-'))
    const file = path.join(dir, 'queue.json')
    const syncWrite = vi.spyOn(fs, 'writeFileSync')
    const asyncWrite = vi.spyOn(fs.promises, 'writeFile')
    try {
      const store = new JsonJobStore(file, { debounceMs: 0 })
      store.save([row('a', 'completed', 1)])
      store.save([row('b', 'completed', 2)])
      store.save([row('c', 'completed', 3)])
      // No blocking disk write on the transition path.
      expect(syncWrite).not.toHaveBeenCalled()
      await store.flush()
      // A burst collapses into the latest payload instead of one write per save.
      expect(asyncWrite.mock.calls.length).toBeLessThanOrEqual(2)
      expect(
        JSON.parse(fs.readFileSync(file, 'utf8')).jobs.map((job: JobRecord) => job.id),
      ).toEqual(['c'])
      // Clean shutdown: the latest state is durable before flushSync returns.
      store.save([row('d', 'completed', 4)])
      store.flushSync()
      expect(
        JSON.parse(fs.readFileSync(file, 'utf8')).jobs.map((job: JobRecord) => job.id),
      ).toEqual(['d'])
    } finally {
      syncWrite.mockRestore()
      asyncWrite.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('load flushes a pending payload so save -> load always round-trips', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-load-'))
    const file = path.join(dir, 'queue.json')
    try {
      // A debounce long enough that only the flush-on-load path can make this pass.
      const store = new JsonJobStore(file, { debounceMs: 60_000 })
      store.save([row('a', 'completed', 1)])
      expect(store.load().map((job) => job.id)).toEqual(['a'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
