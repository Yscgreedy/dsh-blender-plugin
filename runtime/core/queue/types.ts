// Job-queue types: one bounded queue for render and headless work.
//
// The queue is deliberately independent from the legacy synchronous headless
// path: a submitted job gets one id and is observed through the same record
// until it reaches a terminal state.

import type { AvailabilityFailure } from '../availability.js'
import type { JobOwner } from '../sessions/job-owner.js'

export type JobKind = 'render' | 'headless'
export type JobState = 'queued' | 'assigned' | 'running' | 'completed' | 'failed' | 'canceled'
export type JobSlot = 'gpu' | 'cpu'

/**
 * 优先级车道（#35 PR1）：短活和长活不再抢同一条队伍。
 *
 * - `interactive`：交互/质检快图（headless 场景操作、QC 单帧、带 qc/preview/draft 标记的 render）——
 *   等一个槽位就该走，不该排在某条 20 分钟的最终渲染后面。
 * - `heavy`：最终渲染、长烘焙 —— 让位给交互活，但等待时长老化会把它的排序抬回来，
 *   所以"让位"不等于"饿死"（见 scheduler.agingBoost）。
 *
 * 车道只影响**排序**，不影响槽位上限：GPU 仍然只有一个就是只跑一个（不超卖）。
 */
export type JobLane = 'interactive' | 'heavy'

/** render 走 interactive 的显式标记（质检快图 / 草稿 / 预览）。 */
export const QUICK_RENDER_FLAGS: readonly string[] = ['qc', 'preview', 'draft']

/**
 * 作业 → 车道（纯函数，submit 时算一次、没有记录字段时随时可重算）。
 *
 * 顺序：显式 `lane` 参数 > headless 一律 interactive > 带质检标记的 render > 其余 render 归 heavy。
 * 未知的显式值不静默改车道：照常按 kind/标记推断，免得拼错一个字把长渲染塞进快车道。
 */
export function laneFor(kind: JobKind, params: Record<string, unknown>): JobLane {
  const explicit = params.lane
  if (explicit === 'interactive' || explicit === 'heavy') return explicit
  if (kind === 'headless') return 'interactive'
  for (const flag of QUICK_RENDER_FLAGS) if (params[flag] === true) return 'interactive'
  return 'heavy'
}

/** 记录上的车道优先（落盘值决定回读后的排序），缺字段才重算 —— 老记录也能进车道。 */
export function laneOf(job: Pick<JobRecord, 'lane' | 'kind' | 'params'>): JobLane {
  if (job.lane === 'interactive' || job.lane === 'heavy') return job.lane
  return laneFor(job.kind, job.params)
}

export const JOB_STATES: readonly JobState[] = [
  'queued',
  'assigned',
  'running',
  'completed',
  'failed',
  'canceled',
]
export const TERMINAL_STATES: readonly JobState[] = ['completed', 'failed', 'canceled']

export type JobTransitionListener = (ev: {
  job: JobRecord
  from: JobState | null
  to: JobState
  reason: string
  at: number
}) => void

export interface JobEvent {
  at: number
  from: JobState | null
  to: JobState
  slot: JobSlot | null
  pid: number | null
  reason: string
}

export interface JobDecision {
  /** Why this job is (or is not yet) on a slot. */
  outcome: 'admitted' | 'waiting'
  /**
   * 既有语义原样保留（fifo / priority / quota / capacity / virtual_gui），
   * #35 PR1 只**扩枚举**，不重命名任何一条：
   * - `lane`：排在更短（interactive）的活后面；
   * - `aging`：等久了被老化抬到前面的那条活（本次准入的真正原因）；
   * - `fair_share`：同车道同优先级下，另一个 owner 在飞作业更少，先让它跑。
   */
  reason:
    | 'fifo'
    | 'priority'
    | 'quota'
    | 'capacity'
    | 'virtual_gui'
    | 'lane'
    | 'aging'
    | 'fair_share'
    /**
     * 无头 worker 池名额用尽（#31 PR2 的 features.maxHeadlessWorkers）。
     * 与 capacity 分开：capacity 是槽位满，这条是**运维给池子分的名额**满 ——
     * 排队的作业因此显式说明原因，而不是被读成"槽位一直没空"。
     */
    | 'headless_quota'
  detail: string
}

export interface JobLogs {
  stdout: string
  stderr: string
}

export interface JobResult {
  exitCode: number | null
  signal: string | null
  ms: number
  parsed?: unknown
  /** 参数透传回执（R4）：args 分词结果、注入的 env 键、preload 清单、bootstrap 是否开启。 */
  provenance?: Record<string, unknown>
}

/** Persisted job shape. Handles and timers are never part of this record. */
export interface JobRecord {
  id: string
  kind: JobKind
  params: Record<string, unknown>
  state: JobState
  priority: number
  /** 提交时定下的车道（#35 PR1）；老记录没有这个字段时由 laneOf() 按 kind/params 重算。 */
  lane?: JobLane
  slot: JobSlot | null
  owner: JobOwner
  createdAt: number
  updatedAt: number
  assignedAt: number | null
  startedAt: number | null
  finishedAt: number | null
  pid: number | null
  decision: JobDecision | null
  result: JobResult | null
  artifacts: string[]
  /** Headless outdir scan; timestamps alone do not establish which process wrote a file. */
  observedOutputs?: string[]
  logs: JobLogs
  error: AvailabilityFailure | null
  events: JobEvent[]
  /**
   * H5（作业跨 reload）：这条记录是**上一个 Gateway** 留下的、进程已经随换代消失的作业。
   * 它不能自称 running（那会让下一次 status/wait 一直等一个不存在的进程），
   * 也不能假装失败得像"跑完了"—— lost=true 才是诚实答案：id / 参数 / 事件保留，
   * 产物按磁盘台账认领，要产物就重新 submit。
   */
  lost?: boolean
  /** lost 的人话原因（与 events 的 reason 同源） */
  lostReason?: string
  /** 判 lost 的时刻（毫秒时间戳） */
  lostAt?: number
  /** submit 回执专用的入队位次（派生值，不持久化）。 */
  queued_ahead?: number
}

export interface JobExecutionResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  artifacts?: string[]
  observedOutputs?: string[]
  parsed?: unknown
  provenance?: Record<string, unknown>
  error?: AvailabilityFailure
}

export interface JobHandle {
  pid: number | null
  done: Promise<JobExecutionResult>
  cancel: () => void
}

export interface JobExecutor {
  start: (job: JobRecord) => JobHandle
}

export interface JobStore {
  load: () => JobRecord[]
  /**
   * Persist one snapshot. The array belongs to the caller and must be treated as
   * read-only: the queue hands over its live records (no per-save deep clone of
   * every job), so a store that needs a private copy clones internally.
   */
  save: (jobs: JobRecord[]) => void
  /** Make the latest saved snapshot durable before returning (clean shutdown). */
  flushSync?: () => void
  /** Resolve once the latest saved snapshot has been written (tests / orderly stop). */
  flush?: () => Promise<void>
}

export interface QueueCapacity {
  pending: number
  gpu: number
  cpu: number
  ownerQuota: number
  /**
   * 无头 worker 池名额（features.maxHeadlessWorkers，#31 PR2）：0 / 缺省 = 不额外限流。
   *
   * 与 cpu/gpu 槽位是两件事：槽位回答「现在有没有空位」，这条回答「运维给无头池分了
   * 多少名额」。两者同时生效，谁先满谁解释排队原因（capacity / headless_quota）。
   */
  headless?: number
}

export const DEFAULT_CAPACITY: QueueCapacity = { pending: 64, gpu: 1, cpu: 2, ownerQuota: 8 }

/** 一条车道的排队/在跑计数（容量快照，不是容量上限）。 */
export interface LaneCounts {
  queued: number
  active: number
}

/** 一个槽位的占用视图：total 是上限，available 是**现在还能起几个作业**。 */
export interface SlotCounts {
  used: number
  total: number
  available: number
}

export interface GpuSlotCounts extends SlotCounts {
  /** virtual-gui 会话预留的 GPU 槽（既不算 used，也不算 available）。 */
  reserved: number
}

/** 一个实例池的占用读数（#31 PR2）：limit=0 表示未设上限，available 因此是 null 而不是 0。 */
export interface PoolCounts {
  used: number
  limit: number
  available: number | null
  /** 名额来自哪个配置键 / 哪个默认值（排错用，不参与调度）。 */
  source: string
}

/**
 * 容量快照（#35 PR1）：`blender_job action=perf` 的 slots/lanes 就是这份结构。
 * 三个数字各答一个问题：used=已经在跑、reserved=被 virtual-gui 占着不能给我、
 * available=现在再提交还能立刻起几个。
 *
 * pools（#31 PR2）是**两种实例池各自的名额**，与 slots 不是同一维度：
 * slots 说「Blender 作业的槽位」，pools 说「GUI 实例池 / 无头 worker 池的分配合额」。
 * 两个池的占用都在这里，perf 读的就是这一份，不另造工具面。
 */
export interface QueueSnapshot {
  pending: number
  lanes: Record<JobLane, LaneCounts>
  slots: {
    gpu: GpuSlotCounts
    cpu: SlotCounts
    /** headless 作业可用槽：默认走 CPU，params.gpu=true 时也能吃空闲 GPU 槽。 */
    headless: { available: number }
  }
  pools: {
    /** virtual-gui 实例池：used = 会话表里的 GUI 实例（与 gpu.reserved 同源）。 */
    virtualGui: PoolCounts
    /** 无头 worker 池：used = 队列里正在跑（assigned/running）的作业。 */
    headless: PoolCounts
  }
}

export interface SubmitInput extends Record<string, unknown> {
  kind?: JobKind | string
  priority?: number
}
