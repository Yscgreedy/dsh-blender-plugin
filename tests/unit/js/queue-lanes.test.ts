import { describe, expect, it } from 'vitest'
import { JobQueue } from '../../../runtime/core/queue/manager.js'
import { MemoryJobStore } from '../../../runtime/core/queue/store.js'
import {
  AGING_MAX_BOOST,
  AGING_STEP_MS,
  LANE_ADVANTAGE,
  agingBoost,
  explainWaiting,
  nextAdmission,
  queueSnapshot,
} from '../../../runtime/core/queue/scheduler.js'
import { DEFAULT_CAPACITY, laneFor, laneOf } from '../../../runtime/core/queue/types.js'
import type {
  JobExecutor,
  JobKind,
  JobLane,
  JobRecord,
  JobState,
  QueueCapacity,
} from '../../../runtime/core/queue/types.js'
import { formatPerf } from '../../../src/tools/job/presenter.js'

const BASE_MS = 1_700_000_000_000

function cap(over: Partial<QueueCapacity> = {}): QueueCapacity {
  return { ...DEFAULT_CAPACITY, ...over }
}

function job(over: {
  id: string
  kind?: JobKind
  params?: Record<string, unknown>
  state?: JobState
  priority?: number
  createdAt: number
  ownerId?: string
  lane?: JobLane
}): JobRecord {
  const kind = over.kind ?? 'render'
  const state = over.state ?? 'queued'
  const active = state === 'assigned' || state === 'running'
  const slot = state === 'running' ? (kind === 'render' ? 'gpu' : 'cpu') : null
  const params = over.params ?? { kind, file: over.id + '.blend' }
  return {
    id: over.id,
    kind,
    params,
    state,
    priority: over.priority ?? 0,
    slot: active ? slot : null,
    owner: {
      hostId: 'host-a',
      dshSessionId: 'dsh-1',
      agentId: over.ownerId ?? 'agent-main',
    },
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
    ...(over.lane ? { lane: over.lane } : {}),
  }
}

const qcRender = (id: string, createdAt: number): JobRecord =>
  job({ id, params: { kind: 'render', file: id + '.blend', qc: true }, createdAt })

describe('#35 PR1 双车道分类', () => {
  it('把交互/质检快图归 interactive，最终渲染/长烘焙归 heavy', () => {
    expect(laneFor('headless', { script: 'print(1)' })).toBe('interactive')
    expect(laneFor('render', { file: 'final.blend', frames: '1-250' })).toBe('heavy')
    expect(laneFor('render', { file: 'qc.blend', qc: true })).toBe('interactive')
    expect(laneFor('render', { file: 'draft.blend', draft: true })).toBe('interactive')
    expect(laneFor('render', { file: 'preview.blend', preview: true })).toBe('interactive')
  })

  it('显式 lane 参数覆盖推断，未知值不静默改车道', () => {
    expect(laneFor('render', { file: 'x.blend', lane: 'interactive' })).toBe('interactive')
    expect(laneFor('headless', { script: 'print(1)', lane: 'heavy' })).toBe('heavy')
    expect(laneFor('render', { file: 'x.blend', lane: 'bogus' })).toBe('heavy')
    // 落盘记录优先：重启后同一作业仍走同一条车道。
    expect(laneOf(job({ id: 'persisted', createdAt: BASE_MS, lane: 'interactive' }))).toBe(
      'interactive',
    )
    expect(laneOf(job({ id: 'legacy-headless', kind: 'headless', createdAt: BASE_MS }))).toBe(
      'interactive',
    )
    expect(laneOf(job({ id: 'legacy-render', createdAt: BASE_MS }))).toBe('heavy')
  })
})

describe('#35 PR1 短任务延迟可控', () => {
  it('长短混合时短任务在下一个槽位边界先走，长任务只多等一个短任务', () => {
    const now = BASE_MS + 5_000
    const jobs = [
      job({ id: 'long-running', state: 'running', createdAt: BASE_MS - 60_000 }),
      job({ id: 'long-waiting', createdAt: BASE_MS - 10_000 }),
      qcRender('qc-shot', BASE_MS),
    ]
    const pick = nextAdmission(jobs, cap({ gpu: 2, cpu: 2 }), 0, now)
    expect(pick.job?.id).toBe('qc-shot')
    expect(pick.decision).toMatchObject({ outcome: 'admitted', reason: 'lane' })
    // 短任务不插队等槽：它一进槽，长任务立刻跟进 —— 长任务延迟 = 一个短任务。
    const afterShort = jobs.map((j) =>
      j.id === 'qc-shot' ? { ...j, state: 'running' as JobState } : j,
    )
    expect(nextAdmission(afterShort, cap({ gpu: 2, cpu: 2 }), 0, now).job?.id).toBe('long-waiting')
    // 唯一 GPU 槽被长任务占着时，短任务也换不了槽（不超卖，只排队）。
    expect(nextAdmission(jobs, cap({ gpu: 1 }), 0, now).job).toBeNull()
  })
})

describe('#35 PR1 Fair-Share 公平让渡', () => {
  it('单代理占满 ownerQuota 时同组其他代理照常准入', () => {
    const now = BASE_MS + 1_000
    const jobs = [
      job({ id: 'a1', kind: 'headless', state: 'running', createdAt: BASE_MS, ownerId: 'agent-a' }),
      job({
        id: 'a2',
        kind: 'headless',
        state: 'running',
        createdAt: BASE_MS + 1,
        ownerId: 'agent-a',
      }),
      job({ id: 'a3', kind: 'headless', createdAt: BASE_MS + 2, ownerId: 'agent-a' }),
      job({ id: 'b1', kind: 'headless', createdAt: BASE_MS + 3, ownerId: 'agent-b' }),
    ]
    const capacity = cap({ ownerQuota: 2, cpu: 8 })
    expect(explainWaiting(jobs[2], jobs, capacity, 0, now).reason).toBe('quota')
    expect(nextAdmission(jobs, capacity, 0, now).job?.id).toBe('b1')
  })

  it('同车道同优先级按活跃占用让渡：低占用代理先走', () => {
    const now = BASE_MS + 1_000
    const jobs = [
      job({ id: 'a1', kind: 'headless', state: 'running', createdAt: BASE_MS, ownerId: 'agent-a' }),
      job({
        id: 'a2',
        kind: 'headless',
        state: 'running',
        createdAt: BASE_MS + 1,
        ownerId: 'agent-a',
      }),
      job({
        id: 'a3',
        kind: 'headless',
        state: 'running',
        createdAt: BASE_MS + 2,
        ownerId: 'agent-a',
      }),
      job({ id: 'a4', kind: 'headless', createdAt: BASE_MS + 3, ownerId: 'agent-a' }),
      job({ id: 'b1', kind: 'headless', createdAt: BASE_MS + 4, ownerId: 'agent-b' }),
    ]
    const capacity = cap({ cpu: 3, ownerQuota: 8 })
    // 三个 CPU 槽全被 agent-a 占着：谁都不准入，先别乱开新槽。
    expect(nextAdmission(jobs, capacity, 0, now).job).toBeNull()
    // 空出一个槽：占用低的 agent-b 先走（不是最老的 a4）。
    const freed = jobs.map((j) => (j.id === 'a1' ? { ...j, state: 'completed' as JobState } : j))
    const pick = nextAdmission(freed, capacity, 0, now)
    expect(pick.job?.id).toBe('b1')
    expect(pick.decision).toMatchObject({ outcome: 'admitted', reason: 'fair_share' })
    // 同一代理内部仍是 FIFO：给了 b1 之后 a4 不会被 a3 挤掉。
    const afterBoth = freed.map((j) => (j.id === 'b1' ? { ...j, state: 'running' as JobState } : j))
    expect(nextAdmission(afterBoth, cap({ cpu: 4, ownerQuota: 8 }), 0, now).job?.id).toBe('a4')
  })
})

describe('#35 PR1 GPU 不超卖', () => {
  it('两条车道的 GPU 作业共用同一个槽位上限，virtual-gui 预留照旧生效', () => {
    const now = BASE_MS + 1_000
    const running = job({ id: 'gpu-running', state: 'running', createdAt: BASE_MS })
    const jobs = [running, qcRender('qc', BASE_MS + 1), job({ id: 'long', createdAt: BASE_MS + 2 })]
    expect(nextAdmission(jobs, cap({ gpu: 1 }), 0, now).job).toBeNull()
    expect(queueSnapshot(jobs, cap({ gpu: 1 }), 0).slots.gpu).toMatchObject({
      used: 1,
      total: 1,
      available: 0,
    })
    const twoSlots = [running, qcRender('qc2', BASE_MS + 3)]
    const reserved = nextAdmission(twoSlots, cap({ gpu: 2 }), 1, now)
    expect(reserved.job).toBeNull()
    expect(reserved.decision.reason).toBe('virtual_gui')
    expect(queueSnapshot(twoSlots, cap({ gpu: 2 }), 1).slots.gpu).toMatchObject({
      used: 1,
      total: 2,
      reserved: 1,
      available: 0,
    })
  })
})

describe('#35 PR1 heavy 等待时长老化', () => {
  it('等久了的 heavy 能先于新到的 interactive，刚到的 heavy 不能', () => {
    const now = BASE_MS + 200_000
    const fresh = qcRender('fresh-qc', now)
    const aged = job({ id: 'aged-heavy', createdAt: now - 120_000 })
    // 车道优势默认让 fresh-qc 先走；aged-heavy 等够 2 分钟，老化把它翻到前面。
    const pick = nextAdmission([aged, fresh], cap({ gpu: 2, cpu: 2 }), 0, now)
    expect(pick.job?.id).toBe('aged-heavy')
    expect(explainWaiting(fresh, [aged, fresh], cap({ gpu: 2, cpu: 2 }), 0, now).reason).toBe(
      'aging',
    )
    const young = job({ id: 'young-heavy', createdAt: now - 5_000 })
    const youngPick = nextAdmission([young, fresh], cap({ gpu: 2, cpu: 2 }), 0, now)
    expect(youngPick.job?.id).toBe('fresh-qc')
    expect(youngPick.decision.reason).toBe('lane')
  })

  it('老化独立于 FIFO：更年轻的 heavy 靠等待反超排在它前面的 interactive', () => {
    const now = BASE_MS + 200_000
    const olderInteractive = qcRender('older-qc', now - 300_000)
    const youngerAgedHeavy = job({ id: 'younger-heavy', createdAt: now - 120_000 })
    const jobs = [olderInteractive, youngerAgedHeavy]
    expect(nextAdmission(jobs, cap({ gpu: 2, cpu: 2 }), 0, now)).toMatchObject({
      job: { id: 'younger-heavy' },
      decision: { outcome: 'admitted', reason: 'aging' },
    })
    // 同样排位下，刚到的 heavy 就翻不过去（老化还没积累）。
    const justArrived = job({ id: 'just-arrived', createdAt: now - 1_000 })
    expect(
      nextAdmission([olderInteractive, justArrived], cap({ gpu: 2, cpu: 2 }), 0, now).job?.id,
    ).toBe('older-qc')
  })

  it('老化是纯函数且有上限：interactive 不老化，heavy 不会永久压过新任务', () => {
    expect(agingBoost(0, 'heavy')).toBe(0)
    expect(agingBoost(AGING_STEP_MS - 1, 'heavy')).toBe(0)
    expect(agingBoost(AGING_STEP_MS, 'heavy')).toBe(1)
    expect(agingBoost(AGING_STEP_MS * 2, 'heavy')).toBe(2)
    expect(agingBoost(86_400_000, 'heavy')).toBe(AGING_MAX_BOOST)
    expect(agingBoost(86_400_000, 'interactive')).toBe(0)
    expect(AGING_MAX_BOOST).toBeGreaterThan(LANE_ADVANTAGE)
  })
})

describe('#35 PR1 容量快照与 perf 展示', () => {
  it('快照给出各车道排队计数、virtual-gui 预留槽与 headless 可用槽', () => {
    const jobs = [
      job({ id: 'h1', state: 'running', createdAt: BASE_MS }),
      job({ id: 'h2', createdAt: BASE_MS + 1 }),
      job({ id: 'i1', kind: 'headless', state: 'running', createdAt: BASE_MS + 2 }),
      job({ id: 'i2', kind: 'headless', createdAt: BASE_MS + 3 }),
    ]
    const snap = queueSnapshot(jobs, cap({ gpu: 2, cpu: 2 }), 1)
    expect(snap.lanes).toEqual({
      interactive: { queued: 1, active: 1 },
      heavy: { queued: 1, active: 1 },
    })
    expect(snap.slots.gpu).toMatchObject({ used: 1, total: 2, reserved: 1, available: 0 })
    expect(snap.slots.cpu).toMatchObject({ used: 1, total: 2, available: 1 })
    expect(snap.slots.headless.available).toBe(1)
  })

  it('manager.perf 带上车道视图，presenter 把它画出来', () => {
    const executor: JobExecutor = {
      start: () => ({ pid: null, done: new Promise(() => {}), cancel: () => {} }),
    }
    const queue = new JobQueue({
      executor,
      // 内存 store：默认 JsonJobStore 会读盘上真实台账，测试就不可复现了。
      store: new MemoryJobStore(),
      capacity: { gpu: 1, cpu: 2 },
      reservedGpu: () => 1,
      id: () => 'job-lane',
      now: () => BASE_MS,
    })
    const render = queue.submit(
      { hostId: 'host-a', dshSessionId: 'dsh-1', agentId: 'agent-main', role: 'main' },
      { kind: 'render', file: 'final.blend' },
    )
    expect(render.lane).toBe('heavy')
    // 同一条提交路径上的质检快图落到 interactive（marker 决定车道，与 kind 无关）。
    const qc = queue.submit(
      { hostId: 'host-a', dshSessionId: 'dsh-1', agentId: 'agent-main', role: 'main' },
      { kind: 'render', file: 'qc.blend', qc: true },
    )
    expect(qc.lane).toBe('interactive')
    expect(queue.perf().lanes).toEqual({
      interactive: { queued: 1, active: 0 },
      heavy: { queued: 1, active: 0 },
    })
    const text = formatPerf(queue.perf())
    expect(text).toContain('lanes')
    expect(text).toContain('heavy queued=1')
    expect(text).toContain('headless available=')
    expect(text).toContain('virtual-gui reserved=1')
  })
})
