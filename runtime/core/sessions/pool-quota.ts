// 双形态实例池配额（#31 PR2）：virtual-gui 实例池与无头 worker 池的上限解析、占用读数与拒绝回执。
//
// 与 runtime/display/limits.ts 的分工（两者同时生效，谁小谁说话）：
//   · display/limits.ts 回答「这台机器现在还能不能再开一个 Blender 窗口」——内存预算 +
//     结构性上限（virtualGuiMax，低内存降到 2），每次 start 现场读内存；
//   · 本模块回答「运维给两种池各分了多少名额」——纯配置口径，不含内存判断。
// 现场要的是后者：宿主显存/内存被几个窗口吃满时，先关掉一个池再谈内存。
//
// 配置键只有配置文件一条路（dsh-blender.config.json 的 features 段，与
// features.virtualGuiHandshakeMs 同一套写法）：
//   features.maxVirtualGuiInstances  1–16，默认 4（= VIRTUAL_GUI_DEFAULT_MAX）
//   features.maxHeadlessWorkers      0–32，默认 0（0 = 不额外限流，槽位仍由 queue.cpu/gpu 决定）
// 没有环境变量：runtime/config/env.ts 是 DSH_* 名字的唯一真源，而这两条是运行期可调、
// 又不决定进程怎么启动的分配口径 —— fileKey 才是用户真正能改的那条路（.env 里写 DSH_*
// 会让宿主启动期直接抛错，见 env.ts 的 .env 边界）。
import fs from 'node:fs'
import { CONFIG_FILES } from '../../config.js'
import { VIRTUAL_GUI_DEFAULT_MAX, VIRTUAL_GUI_MAX_CEILING } from '../../display/limits.js'
import { isRecord } from '../../foundation/json.js'
import { availabilityFailure } from '../availability.js'
import type { AvailabilityFailure } from '../availability.js'

export type PoolName = 'virtual-gui' | 'headless'

/** virtual-gui 实例池默认名额：与 display/limits.ts 的机器口径同值，默认行为不变。 */
export const DEFAULT_MAX_VIRTUAL_GUI_INSTANCES = VIRTUAL_GUI_DEFAULT_MAX
/** 无头 worker 池默认名额：0 = 不额外限流（既有 cpu/gpu 槽位就是默认上限）。 */
export const DEFAULT_MAX_HEADLESS_WORKERS = 0
/** 无头池天花板：队列本身很少超过这个数，超过就是配置写错了。 */
export const MAX_HEADLESS_WORKERS_CEILING = 32
/** 配置文件的复用窗口：改文件后 ≤ 这个毫秒数生效，不必重启 DSH。 */
export const POOL_QUOTA_CACHE_MS = 250

/** 一个池的上限读数：limit=0 表示「未设上限」（只有 headless 池允许）。 */
export interface PoolLimitView {
  limit: number
  /** file:<路径> / default / invalid:<路径> —— 排错时看这条就够。 */
  source: string
}

export interface PoolQuotaLimits {
  virtualGui: PoolLimitView
  headless: PoolLimitView
}

function countOf(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.floor(n)
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 一条上限的解析：非法值不静默变成上限（那会把池放开），退回内置默认并留下 invalid 来源。
 * allowZero 只有 headless 池为 true：0 是「不设上限」的显式写法，不是「写错了」。
 */
function limitOf(
  raw: unknown,
  fallback: number,
  ceiling: number,
  allowZero: boolean,
  from: string,
): PoolLimitView {
  if (raw === undefined || raw === null || raw === '') return { limit: fallback, source: 'default' }
  const n = Number(raw)
  const tooSmall = allowZero ? n < 0 : n < 1
  if (!Number.isFinite(n) || tooSmall) return { limit: fallback, source: 'invalid:' + from }
  return { limit: Math.min(ceiling, Math.floor(n)), source: from }
}

function defaults(): PoolQuotaLimits {
  return {
    virtualGui: { limit: DEFAULT_MAX_VIRTUAL_GUI_INSTANCES, source: 'default' },
    headless: { limit: DEFAULT_MAX_HEADLESS_WORKERS, source: 'default' },
  }
}

/** 第一个存在且能解析成对象的配置文件说了算（与 runtime/config.ts 同一候选链）。 */
function loadFromFiles(files: readonly string[]): PoolQuotaLimits {
  for (const file of files) {
    const cfg = readJsonFile(file)
    if (!isRecord(cfg)) continue
    const features = isRecord(cfg.features) ? cfg.features : {}
    const from = 'file:' + file
    return {
      virtualGui: limitOf(
        features.maxVirtualGuiInstances,
        DEFAULT_MAX_VIRTUAL_GUI_INSTANCES,
        VIRTUAL_GUI_MAX_CEILING,
        false,
        from,
      ),
      headless: limitOf(
        features.maxHeadlessWorkers,
        DEFAULT_MAX_HEADLESS_WORKERS,
        MAX_HEADLESS_WORKERS_CEILING,
        true,
        from,
      ),
    }
  }
  return defaults()
}

interface QuotaCache {
  key: string
  at: number
  limits: PoolQuotaLimits
}
let cache: QuotaCache | null = null
/** 测试接缝：钉住名额来源（null = 恢复读配置文件）。生产路径不调用它。 */
let pinned: PoolQuotaLimits | null = null

/**
 * 把名额来源钉成固定值（测试用）。
 *
 * 为什么需要：单测不能读操作者机器上的 dsh-blender.config.json —— 否则「上限是多少」
 * 会随环境漂移，断言只能放宽成「大于 0」那种没有意义的形状。与 consent-policy 的
 * resetConsentPolicyCache 同一类接缝：只换来源，不改判定逻辑。
 */
export function pinPoolQuotaLimitsForTest(next: PoolQuotaLimits | null): void {
  pinned = next
  cache = null
}

/**
 * 两种池的配置上限（带 250 ms 复用窗口）。
 *
 * files 可注入：测试用临时配置文件，不读操作者机器上的 dsh-blender.config.json。
 * 否则本机的 features.maxVirtualGuiInstances 会让断言随环境漂移。
 */
export function readPoolQuotaLimits(
  files: readonly string[] = CONFIG_FILES,
  now = Date.now(),
): PoolQuotaLimits {
  if (pinned) return pinned
  const key = files.join('|')
  if (cache && cache.key === key && now - cache.at < POOL_QUOTA_CACHE_MS) return cache.limits
  const limits = loadFromFiles(files)
  cache = { key, at: now, limits }
  return limits
}

/** 测试接缝：忘掉缓存（改完配置文件立刻生效）。 */
export function resetPoolQuotaCache(): void {
  cache = null
}

/** 一个池此刻的占用读数：used 由调用方数（virtual-gui 数会话，headless 数在跑作业）。 */
export interface PoolQuotaView {
  pool: PoolName
  used: number
  /** 0 = 未设上限。 */
  limit: number
  /** 还能进几个；null = 未设上限（不是 0，0 是「一个都进不去」）。 */
  available: number | null
  ok: boolean
  reason: 'ok' | 'virtual_gui_quota' | 'headless_quota'
  source: string
}

export function poolQuota(
  pool: PoolName,
  used: number,
  limits: PoolQuotaLimits = readPoolQuotaLimits(),
): PoolQuotaView {
  const chosen = pool === 'virtual-gui' ? limits.virtualGui : limits.headless
  const count = countOf(used)
  const limit = Math.max(0, countOf(chosen.limit))
  const reason: PoolQuotaView['reason'] =
    pool === 'virtual-gui' ? 'virtual_gui_quota' : 'headless_quota'
  if (!limit)
    return {
      pool,
      used: count,
      limit: 0,
      available: null,
      ok: true,
      reason: 'ok',
      source: chosen.source,
    }
  const available = Math.max(0, limit - count)
  return {
    pool,
    used: count,
    limit,
    available,
    ok: available > 0,
    reason: available > 0 ? 'ok' : reason,
    source: chosen.source,
  }
}

/** 配置键名（回执里必须指到用户能改的那一行）。 */
export function poolQuotaKey(pool: PoolName): string {
  return pool === 'virtual-gui' ? 'features.maxVirtualGuiInstances' : 'features.maxHeadlessWorkers'
}

/**
 * 超额的统一回执。
 *
 * 保留既有 stage=session / code=capacity 这一对（调用方的分支不需要为配额再长一层），
 * 差异全在 evidence.reason：limit（机器口径到顶）/ memory（内存不够）/ virtual_gui_quota /
 * headless_quota（分配名额到顶）。三种都是 degraded 而不是 pass —— 没有多起一个进程。
 */
export function poolQuotaFailure(view: PoolQuotaView): AvailabilityFailure {
  const poolLabel =
    view.pool === 'virtual-gui' ? 'virtual-gui instance pool' : 'headless worker pool'
  return availabilityFailure({
    stage: 'session',
    code: 'capacity',
    rootCause:
      poolLabel +
      ' is full: ' +
      String(view.used) +
      '/' +
      String(view.limit) +
      ' (limit from ' +
      view.source +
      ')',
    fix:
      'stop one instance of this pool, or raise ' +
      poolQuotaKey(view.pool) +
      ' in dsh-blender.config.json (' +
      (view.pool === 'virtual-gui' ? '1-16' : '0-32, 0 = uncapped') +
      '), then retry',
    fallback: {
      kind: 'degraded',
      summary:
        'no extra Blender process was started: the ' +
        view.pool +
        ' pool is at its configured limit',
    },
    evidence: {
      reason: view.reason,
      pool: view.pool,
      used: view.used,
      limit: view.limit,
      available: view.available,
      source: view.source,
      config_key: poolQuotaKey(view.pool),
    },
  })
}
