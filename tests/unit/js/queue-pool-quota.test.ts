import { describe, expect, it, vi } from 'vitest'
import { JobQueue } from '../../../runtime/core/queue/manager.js'
import { MemoryJobStore } from '../../../runtime/core/queue/store.js'
import {
  explainWaiting,
  headlessQuotaReached,
  nextAdmission,
  queueSnapshot,
} from '../../../runtime/core/queue/scheduler.js'
import type { SnapshotPoolLimits } from '../../../runtime/core/queue/scheduler.js'
import { DEFAULT_CAPACITY } from '../../../runtime/core/queue/types.js'
import type {
  JobExecutor,
  JobHandle,
  JobKind,
  JobRecord,
  JobState,
  QueueCapacity,
} from '../../../runtime/core/queue/types.js'
import type { CallerIdentity } from '../../../runtime/core/sessions/types.js'

const BASE_MS = 1_700_000_000_000
const main: CallerIdentity = {
  hostId: 'host-a',
  dshSessionId: 'dsh-1',
  agentId: 'agent-main',
  role: 'main',
}

function cap(over: Partial<QueueCapacity> = {}): QueueCapacity {
  return { ...DEFAULT_CAPACITY, ...over }
}

function job(over: { id: string; kind?: JobKind; state?: JobState; createdAt: number }): JobRecord {
  const kind = over.kind ?? 'headless'
  const state = over.state ?? 'queued'
  const active = state === 'assigned' || state === 'running'
  return {
    id: over.id,
    kind,
    params: { kind, script: 'print(1)' },
    state,
    priority: 0,
    slot: active ? 'cpu' : null,
    owner: { hostId: 'host-a', dshSessionId: 'dsh-1', agentId: 'agent-main' },
    createdAt: over.createdAt,
    updatedAt: over.createdAt,
    assignedAt: active ? over.createdAt : null,
    startedAt: state === 'running' ? over.createdAt : null,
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

interface Start {
  job: JobRecord
  resolve: (r: Awaited<JobHandle['done']>) => void
}

class FakeExecutor implements JobExecutor {
  starts: Start[] = []
  start(current: JobRecord): JobHandle {
    let resolve!: Start['resolve']
    const done = new Promise<Awaited<JobHandle['done']>>((r) => {
      resolve = r
    })
    this.starts.push({ job: current, resolve })
    return { pid: 1000 + this.starts.length, done, cancel: vi.fn() }
  }
  finish(index = 0): void {
    this.starts[index].resolve({ exitCode: 0, signal: null, stdout: 'ok', stderr: '' })
  }
}

function poolLimits(virtualGui: number, headless: number): SnapshotPoolLimits {
  return {
    virtualGui: { limit: virtualGui, source: 'file:test' },
    headless: { limit: headless, source: 'file:test' },
  }
}

function setup(
  over: { capacity?: Partial<QueueCapacity>; reserved?: number; pools?: SnapshotPoolLimits } = {},
) {
  const executor = new FakeExecutor()
  let id = 0
  const queue = new JobQueue({
    executor,
    store: new MemoryJobStore(),
    capacity: over.capacity,
    reservedGpu: () => over.reserved || 0,
    poolLimits: () => over.pools || poolLimits(0, 0),
    id: () => 'job-' + ++id,
    now: () => BASE_MS + id,
  })
  return { queue, executor }
}

describe('headless worker pool quota (#31 PR2)', () => {
  it('stays out of the way with the default capacity (headless = 0 means uncapped)', () => {
    const jobs = [
      job({ id: 'a', state: 'running', createdAt: BASE_MS }),
      job({ id: 'b', state: 'running', createdAt: BASE_MS + 1 }),
      job({ id: 'c', state: 'running', createdAt: BASE_MS + 2 }),
    ]
    expect(headlessQuotaReached(jobs, cap({ cpu: 8 }))).toBe(false)
    expect(headlessQuotaReached(jobs, cap({ cpu: 8, headless: 0 }))).toBe(false)
  })

  it('counts running work against the pool and blocks the next job by name', () => {
    const running = job({ id: 'a', state: 'running', createdAt: BASE_MS })
    const queued = job({ id: 'b', createdAt: BASE_MS + 1 })
    const jobs = [running, queued]
    const capacity = cap({ cpu: 8, headless: 1 })
    expect(headlessQuotaReached(jobs, capacity)).toBe(true)
    const admission = nextAdmission(jobs, capacity, 0, BASE_MS + 2)
    expect(admission.job).toBeNull()
    expect(admission.decision).toMatchObject({ outcome: 'waiting', reason: 'headless_quota' })
    expect(admission.decision.detail).toContain('features.maxHeadlessWorkers')
    // 槽位还有空（cpu 8 只用了 1），原因必须说"池名额"而不是"槽位满"。
    expect(explainWaiting(queued, jobs, capacity, 0, BASE_MS + 2).reason).toBe('headless_quota')
  })

  it('keeps the slot reason when the slots themselves are the binding limit', () => {
    const running = job({ id: 'a', state: 'running', createdAt: BASE_MS })
    const queued = job({ id: 'b', createdAt: BASE_MS + 1 })
    const jobs = [running, queued]
    expect(explainWaiting(queued, jobs, cap({ cpu: 1 }), 0, BASE_MS + 2).reason).toBe('capacity')
  })

  it('admits the waiting job again as soon as a running job finishes', () => {
    const jobs = [
      job({ id: 'a', state: 'running', createdAt: BASE_MS }),
      job({ id: 'b', createdAt: BASE_MS + 1 }),
    ]
    const capacity = cap({ cpu: 8, headless: 1 })
    expect(nextAdmission(jobs, capacity, 0, BASE_MS + 2).job).toBeNull()
    jobs[0].state = 'completed'
    expect(nextAdmission(jobs, capacity, 0, BASE_MS + 3).job?.id).toBe('b')
  })

  it('queues through the manager with the explicit reason and runs after the release', () => {
    const { queue, executor } = setup({ capacity: { headless: 1, cpu: 8 } })
    const first = queue.submit(main, { kind: 'headless', script: 'print(1)' })
    const second = queue.submit(main, { kind: 'headless', script: 'print(2)' })
    expect(executor.starts).toHaveLength(1)
    expect(queue.status(first.id)?.state).toBe('running')
    expect(queue.status(second.id)?.state).toBe('queued')
    // 提交回执就能看到原因（不是静默排队）。
    expect(second.decision).toMatchObject({ outcome: 'waiting', reason: 'headless_quota' })
    expect(queue.status(second.id)?.decision?.reason).toBe('headless_quota')
    executor.finish(0)
    return Promise.resolve().then(() => {
      expect(queue.status(second.id)?.state).toBe('running')
      expect(executor.starts).toHaveLength(2)
    })
  })
})

describe('capacity snapshot carries both pools (#31 PR2)', () => {
  it('reports each pool with used / limit / available and the limit source', () => {
    const jobs = [
      job({ id: 'a', state: 'running', createdAt: BASE_MS }),
      job({ id: 'b', createdAt: BASE_MS + 1 }),
    ]
    const snap = queueSnapshot(jobs, cap({ cpu: 4, headless: 3 }), 2, poolLimits(4, 0))
    expect(snap.pools).toEqual({
      virtualGui: { used: 2, limit: 4, available: 2, source: 'file:test' },
      headless: { used: 1, limit: 3, available: 2, source: 'file:test' },
    })
    // 既有字段没动：reserved 仍只出现在 slots.gpu。
    expect(snap.slots.gpu).toMatchObject({ used: 0, total: 1, reserved: 2, available: 0 })
  })

  it('says "no cap" with a null available instead of a zero', () => {
    const snap = queueSnapshot([], cap({ cpu: 2 }), 0, poolLimits(0, 0))
    expect(snap.pools.virtualGui).toMatchObject({ used: 0, limit: 0, available: null })
    expect(snap.pools.headless).toMatchObject({ used: 0, limit: 0, available: null })
  })

  it('exposes the pools through perf so the capacity view reads one source', () => {
    const { queue } = setup({ capacity: { cpu: 4, headless: 2 }, pools: poolLimits(4, 2) })
    queue.submit(main, { kind: 'headless', script: 'print(1)' })
    const perf = queue.perf()
    expect(perf.pools).toMatchObject({
      virtualGui: { used: 0, limit: 4, available: 4 },
      headless: { used: 1, limit: 2, available: 1 },
    })
    // 两个池的占用与既有字段同源：reserved=virtual-gui 计数，headless=在跑的作业数。
    const slots = perf.slots as Record<string, Record<string, number>>
    expect(slots.gpu.reserved).toBe(0)
    expect(perf.capacity).toMatchObject({ headless: 2 })
  })

  it('takes the headless pool limit from the queue capacity when one is configured', () => {
    const { queue } = setup({ capacity: { headless: 3 }, pools: poolLimits(4, 9) })
    expect(queue.perf().pools).toMatchObject({ headless: { limit: 3 } })
  })

  it('picks up hot-reloaded poolLimits in both admission and perf when capacity.headless is not fixed', () => {
    let dynamicHeadless = 1
    const executor = new FakeExecutor()
    let id = 0
    const queue = new JobQueue({
      executor,
      store: new MemoryJobStore(),
      capacity: { cpu: 8 },
      poolLimits: () => poolLimits(4, dynamicHeadless),
      id: () => 'job-' + ++id,
      now: () => BASE_MS + id,
    })
    queue.submit(main, { kind: 'headless', script: 'print(1)' })
    const second = queue.submit(main, { kind: 'headless', script: 'print(2)' })
    expect(executor.starts).toHaveLength(1)
    expect(second.decision).toMatchObject({ outcome: 'waiting', reason: 'headless_quota' })
    expect(queue.perf().pools).toMatchObject({ headless: { used: 1, limit: 1, available: 0 } })

    // 热更新配置：提高名额后 perf 立即反映，且后续提交按新上限准入。
    dynamicHeadless = 3
    expect(queue.perf().pools).toMatchObject({ headless: { used: 1, limit: 3, available: 2 } })
    queue.submit(main, { kind: 'headless', script: 'print(3)' })
    expect(executor.starts).toHaveLength(3)

    // 热更新配置：调回 0（不设上限）后 perf 应回到 unlimited（available=null），而非被旧启动值遮蔽。
    dynamicHeadless = 0
    expect(queue.perf().pools).toMatchObject({ headless: { used: 3, limit: 0, available: null } })
  })
})
