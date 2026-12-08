// HTTP 服务配置与请求统计。PORT/HOST 在模块加载时解析一次，保持与拆分前一致。
import { CFG } from '../config.js'
import { parsePortArg } from '../ports.js'

const argv = process.argv.slice(2)
export const PORT = parsePortArg(argv) ?? Number(process.env.VIEWPORT_PORT || CFG.httpPort)
export const HOST = '127.0.0.1'

export interface HttpStats {
  [k: string]: unknown
  frames: number
  acts: number
  cmds: number
  loops: number
  views: number
  headless: number
  plan: number
  worker: number
  txn: number
  preset: number
  job: number
  selections: number
  lastSelectionMs: number | null
  lastPlanMs: number | null
  lastViewMs: number | null
  lastHeadlessMs: number | null
  lastFrameMs: number | null
  lastActMs: number | null
  lastError: string | null
  startedAt: number
  launches?: number
  lastLaunchMs?: number | null
  perf?: number
  opt?: number
  staleLeasesReclaimed?: number
  lastLeaseNote?: string | null
}
export const stats: HttpStats = {
  frames: 0,
  acts: 0,
  cmds: 0,
  loops: 0,
  views: 0,
  headless: 0,
  plan: 0,
  worker: 0,
  txn: 0,
  preset: 0,
  job: 0,
  selections: 0,
  lastSelectionMs: null,
  lastPlanMs: null,
  lastViewMs: null,
  lastHeadlessMs: null,
  lastFrameMs: null,
  lastActMs: null,
  lastError: null,
  startedAt: Date.now(),
}

/** v0.9.4：各路由最近 20 次耗时的 p50/p95 —— 只观测，不自动重启。 */
const RTT_N = 20
export const RTT: Record<string, number[]> = {
  frame: [],
  act: [],
  view: [],
  headless: [],
  plan: [],
  worker: [],
  job: [],
}
export function pushRtt(kind: string, ms: unknown): void {
  const a = RTT[kind]
  if (!a) return
  const v = Number(ms)
  a.push(Number.isFinite(v) ? Math.round(v) : 0)
  if (a.length > RTT_N) a.shift()
}
export function rttView(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(RTT)) {
    const raw = RTT[k]
    const sorted = raw.slice().sort((x, y) => x - y)
    const q = (p: number): number | null =>
      sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null
    out[k] = {
      last: raw.length ? raw[raw.length - 1] : null,
      p50: q(0.5),
      p95: q(0.95),
      n: raw.length,
    }
  }
  return out
}

/** 每路由请求计数（诊断用：判断是否还有旧标签页在轮询已删除的接口） */
export const reqCounts = new Map<string, number>()
/** 未匹配任何路由的请求都计入这一个键（404 不再按 URL 建键）。 */
export const REQ_COUNTS_MISS = '__404__'
/** 超过上限后的溢出桶，保证 map 不会无界增长。 */
export const REQ_COUNTS_OVERFLOW = '__other__'
/**
 * 硬上限（#74）：这个 map 只用于诊断，但旧实现以**原始 URL** 为键，
 * 每个 404 / 每个动态段都会永久加一个键 —— 长跑的 Gateway 会把它养到无限大。
 * 现在键来自固定集合（路由模板 / __404__），再加一道硬上限做保险。
 */
export const MAX_REQ_COUNTS = 128
export function bump(p: string): void {
  const key = reqCounts.has(p) || reqCounts.size < MAX_REQ_COUNTS ? p : REQ_COUNTS_OVERFLOW
  reqCounts.set(key, (reqCounts.get(key) || 0) + 1)
}
