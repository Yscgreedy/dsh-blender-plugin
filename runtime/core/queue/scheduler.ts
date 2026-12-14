// Queue admission policy: two lanes (short work first), aging for long work,
// fair-share inside a lane, bounded slots, owner quota.
//
// The policy is pure so tests can prove that a running GPU render is never
// oversold, that a short job only ever waits one slot boundary behind a long
// one, and that a long job cannot be starved forever by a stream of short ones.
import { TERMINAL_STATES, laneOf } from './types.js'
import type {
  JobDecision,
  JobKind,
  JobLane,
  JobRecord,
  JobSlot,
  LaneCounts,
  QueueCapacity,
  QueueSnapshot,
} from './types.js'

export function isTerminal(job: JobRecord): boolean {
  return (TERMINAL_STATES as readonly string[]).includes(job.state)
}

export function slotFor(kind: JobKind, params: Record<string, unknown>): JobSlot {
  if (kind === 'render') return 'gpu'
  return params.gpu === true ? 'gpu' : 'cpu'
}

export function pendingCount(jobs: JobRecord[]): number {
  return jobs.filter((j) => j.state === 'queued' || j.state === 'assigned' || j.state === 'running')
    .length
}

export function slotUse(jobs: JobRecord[], slot: JobSlot): number {
  return jobs.filter((j) => j.slot === slot && !isTerminal(j)).length
}

export function ownerUse(jobs: JobRecord[], ownerKey: string): number {
  // Quota bounds concurrency, not the number of waiting rows: a queued job that
  // counts against its own owner can never be admitted.
  return jobs.filter(
    (j) => (j.state === 'assigned' || j.state === 'running') && ownerKeyOf(j) === ownerKey,
  ).length
}

export function ownerKeyOf(job: JobRecord): string {
  return [job.owner.hostId, job.owner.dshSessionId, job.owner.agentId].join('\u0000')
}

/** interactive 车道的排序优势（priority 单位）：短活默认先走，但可以被显式 priority 压过。 */
export const LANE_ADVANTAGE = 4
/** heavy 每等这么久，排序抬升 1 —— 只按等待时长，不看提交次序。 */
export const AGING_STEP_MS = 15_000
/** 老化上限必须大于 LANE_ADVANTAGE：等够久的 heavy 才能反超新到的 interactive。 */
export const AGING_MAX_BOOST = LANE_ADVANTAGE + 1
/** Fair-Share 的"近期准入"回看窗口。 */
export const FAIR_SHARE_WINDOW_MS = 5 * 60_000
/** 活跃占用比近期准入更能说明"谁在霸占队列"，所以占用权重高一个量级。 */
const FAIR_SHARE_LOAD_WEIGHT = 1000

/**
 * heavy 等待时长老化（纯函数）：每满 AGING_STEP_MS 抬升 1，封顶 AGING_MAX_BOOST。
 * interactive 不老化 —— 短活本身就该先走，没有"等太久"的问题。
 */
export function agingBoost(waitedMs: number, lane: JobLane): number {
  if (lane !== 'heavy') return 0
  const steps = Math.floor(Math.max(0, waitedMs) / AGING_STEP_MS)
  return Math.min(AGING_MAX_BOOST, steps)
}

/** 排序分：priority + 车道优势 + 老化。分数相同才看 Fair-Share 与 FIFO。 */
export function rankOf(job: JobRecord, now: number): number {
  const lane = laneOf(job)
  const edge = lane === 'interactive' ? LANE_ADVANTAGE : 0
  return job.priority + edge + agingBoost(now - job.createdAt, lane)
}

/** 每个 owner 当前 assigned/running 的作业数（Fair-Share 的主信号）。 */
export function ownerLoadMap(jobs: JobRecord[]): Map<string, number> {
  const loads = new Map<string, number>()
  for (const job of jobs) {
    if (job.state !== 'assigned' && job.state !== 'running') continue
    const key = ownerKeyOf(job)
    loads.set(key, (loads.get(key) ?? 0) + 1)
  }
  return loads
}

/** 回看窗口内每个 owner 的准入次数（Fair-Share 的次信号：刚拿过槽的往后稍）。 */
export function recentAdmissionCounts(
  jobs: JobRecord[],
  now: number,
  windowMs = FAIR_SHARE_WINDOW_MS,
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const job of jobs) {
    if (!job.assignedAt) continue
    const age = now - job.assignedAt
    if (age < 0 || age > windowMs) continue
    const key = ownerKeyOf(job)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

function fairness(job: JobRecord, loads: Map<string, number>, recent: Map<string, number>): number {
  const key = ownerKeyOf(job)
  return (loads.get(key) ?? 0) * FAIR_SHARE_LOAD_WEIGHT + (recent.get(key) ?? 0)
}

export interface RankedRow {
  job: JobRecord
  index: number
  rank: number
  lane: JobLane
}

export interface AdmissionOrder {
  rows: RankedRow[]
  loads: Map<string, number>
  recent: Map<string, number>
}

/**
 * 排队行的准入次序（只含 queued）：排序分降序 → Fair-Share 低占用优先 → FIFO。
 * 纯函数，测试可以直接断言次序，不必等真实时序。
 */
export function admissionOrder(jobs: JobRecord[], now: number): AdmissionOrder {
  const loads = ownerLoadMap(jobs)
  const recent = recentAdmissionCounts(jobs, now)
  const rows = jobs
    .map((job, index) => ({ job, index, rank: rankOf(job, now), lane: laneOf(job) }))
    .filter((row) => row.job.state === 'queued')
    .sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank
      const share = fairness(a.job, loads, recent) - fairness(b.job, loads, recent)
      if (share !== 0) return share
      const age = a.job.createdAt - b.job.createdAt
      return age !== 0 ? age : a.index - b.index
    })
  return { rows, loads, recent }
}

/** submit 回执的入队位次：按同一套排序分算，和真实准入次序同源。 */
export function queuedAheadCount(jobs: JobRecord[], job: JobRecord, now: number): number {
  const rank = rankOf(job, now)
  let ahead = 0
  for (const other of jobs) {
    if (other.state !== 'queued') continue
    const otherRank = rankOf(other, now)
    if (otherRank > rank || (otherRank === rank && other.createdAt < job.createdAt)) ahead += 1
  }
  return ahead
}

function canUseSlot(
  job: JobRecord,
  jobs: JobRecord[],
  capacity: QueueCapacity,
  reservedGpu: number,
): boolean {
  const slot = slotFor(job.kind, job.params)
  if (slot === 'gpu') return slotUse(jobs, 'gpu') < Math.max(0, capacity.gpu - reservedGpu)
  return slotUse(jobs, 'cpu') < capacity.cpu
}

export interface Admission {
  job: JobRecord | null
  decision: JobDecision
}

function laneEdge(lane: JobLane): number {
  return lane === 'interactive' ? LANE_ADVANTAGE : 0
}

/** 这一行凭什么越过队头（row === head 时就是它自己，原因仍是 fifo）。 */
function admissionReason(
  row: RankedRow,
  head: RankedRow,
  order: AdmissionOrder,
  now: number,
): JobDecision['reason'] {
  if (row === head) return 'fifo'
  if (laneEdge(row.lane) > laneEdge(head.lane)) return 'lane'
  const rowAging = agingBoost(now - row.job.createdAt, row.lane)
  const headAging = agingBoost(now - head.job.createdAt, head.lane)
  if (rowAging > headAging) return 'aging'
  if (fairness(row.job, order.loads, order.recent) < fairness(head.job, order.loads, order.recent))
    return 'fair_share'
  return 'priority'
}

/** Return the next job that may start, or a waiting explanation for the head. */
export function nextAdmission(
  jobs: JobRecord[],
  capacity: QueueCapacity,
  reservedGpu = 0,
  now = Date.now(),
): Admission {
  const order = admissionOrder(jobs, now)
  const queued = order.rows
  if (queued.length === 0) return { job: null, decision: waiting('capacity', 'no queued jobs') }
  const head = queued.reduce((best, row) =>
    row.job.createdAt < best.job.createdAt ||
    (row.job.createdAt === best.job.createdAt && row.index < best.index)
      ? row
      : best,
  )
  let blocked: JobDecision | null = null
  for (const row of queued) {
    const job = row.job
    if (ownerUse(jobs, ownerKeyOf(job)) >= capacity.ownerQuota) {
      blocked = blocked || waiting('quota', 'owner quota is full')
      continue
    }
    if (!canUseSlot(job, jobs, capacity, reservedGpu)) {
      const reason: JobDecision['reason'] =
        reservedGpu > 0 && slotFor(job.kind, job.params) === 'gpu' ? 'virtual_gui' : 'capacity'
      blocked = blocked || waiting(reason, 'target slot is busy')
      continue
    }
    return {
      job,
      decision: {
        outcome: 'admitted',
        reason: admissionReason(row, head, order, now),
        detail: slotFor(job.kind, job.params) + ' slot admitted',
      },
    }
  }
  return {
    job: null,
    decision: blocked || waiting('capacity', 'no queued job fits the current slots'),
  }
}

export function waiting(reason: JobDecision['reason'], detail: string): JobDecision {
  return { outcome: 'waiting', reason, detail }
}

export function explainWaiting(
  job: JobRecord,
  jobs: JobRecord[],
  capacity: QueueCapacity,
  reservedGpu = 0,
  now = Date.now(),
): JobDecision {
  if (job.state !== 'queued') return job.decision || waiting('capacity', 'job is not queued')
  if (ownerUse(jobs, ownerKeyOf(job)) >= capacity.ownerQuota)
    return waiting('quota', 'owner quota is full')
  if (!canUseSlot(job, jobs, capacity, reservedGpu))
    return waiting(
      reservedGpu > 0 && slotFor(job.kind, job.params) === 'gpu' ? 'virtual_gui' : 'capacity',
      'target slot is busy',
    )
  const order = admissionOrder(jobs, now)
  const at = order.rows.findIndex((row) => row.job.id === job.id)
  const self = at < 0 ? null : order.rows[at]
  const ahead = self ? order.rows.slice(0, at) : []
  if (!self || ahead.length === 0)
    return waiting('fifo', 'waiting for an earlier job at the same priority')
  if (ahead.some((row) => laneEdge(row.lane) > laneEdge(self.lane)))
    return waiting('lane', 'a shorter interactive job is ahead in the queue')
  const selfAging = agingBoost(now - job.createdAt, self.lane)
  if (ahead.some((row) => agingBoost(now - row.job.createdAt, row.lane) > selfAging))
    return waiting('aging', 'a long-waiting job was aged ahead of this one')
  const selfShare = fairness(job, order.loads, order.recent)
  if (ahead.some((row) => fairness(row.job, order.loads, order.recent) < selfShare))
    return waiting('fair_share', 'another owner has fewer jobs in flight')
  return waiting('fifo', 'waiting for an earlier job at the same priority')
}

/**
 * 容量快照（#35 PR1）：车道排队计数 + virtual-gui 预留后的 GPU 可用槽 + headless 可用槽。
 * 只读派生值：不落盘、不改状态，perf 与测试共用同一份算术。
 */
export function queueSnapshot(
  jobs: JobRecord[],
  capacity: QueueCapacity,
  reservedGpu = 0,
): QueueSnapshot {
  const lanes: Record<JobLane, LaneCounts> = {
    interactive: { queued: 0, active: 0 },
    heavy: { queued: 0, active: 0 },
  }
  for (const job of jobs) {
    const counts = lanes[laneOf(job)]
    if (job.state === 'queued') counts.queued += 1
    else if (job.state === 'assigned' || job.state === 'running') counts.active += 1
  }
  const gpuUsed = slotUse(jobs, 'gpu')
  const cpuUsed = slotUse(jobs, 'cpu')
  const reserved = Math.max(0, reservedGpu)
  const gpuFree = Math.max(0, capacity.gpu - reserved - gpuUsed)
  const cpuFree = Math.max(0, capacity.cpu - cpuUsed)
  return {
    pending: pendingCount(jobs),
    lanes,
    slots: {
      gpu: { used: gpuUsed, total: capacity.gpu, reserved, available: gpuFree },
      cpu: { used: cpuUsed, total: capacity.cpu, available: cpuFree },
      // headless 默认吃 CPU 槽；params.gpu=true 时也能吃空闲 GPU 槽。
      headless: { available: cpuFree + gpuFree },
    },
  }
}
