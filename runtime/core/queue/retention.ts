// 终态作业保留：有上限的台账，最旧的先走。
//
// 无上限的话内存、持久化文件与每次 list() 都随 Gateway 在线时长增长，而每行最多带 64 KiB
// stdout。保留是对记录的纯决策，所以住在这里；manager 只提供时钟与策略。
import type { JobRecord } from './types.js'

/** Terminal records kept per queue by default: the newest N survive. */
export const DEFAULT_MAX_TERMINAL_JOBS = 100
/** Terminal records older than this are dropped on restore and after every finish. */
export const DEFAULT_TERMINAL_TTL_MS = 7 * 24 * 60 * 60 * 1000

export interface RetentionPolicy {
  /** How many terminal records survive (newest first); 0 keeps none. */
  maxTerminalJobs: number
  /** Terminal records older than this (ms) are dropped; 0 disables the TTL. */
  terminalTtlMs: number
}

/** Retention timestamp: finishedAt is written at the terminal transition, then the generic ones. */
export function retentionStamp(job: JobRecord): number {
  const n = Number(job.finishedAt ?? job.updatedAt ?? job.createdAt)
  return Number.isFinite(n) ? n : 0
}

/** Non-negative integer option, or the documented default for anything unusable. */
export function retentionOption(value: unknown, fallback: number): number {
  const n = Number(value)
  if (value === undefined || value === null || !Number.isFinite(n) || n < 0) return fallback
  return Math.trunc(n)
}

/** The two injectable knobs (0 = keep no terminal records / no TTL). */
export function retentionPolicy(opts: {
  maxTerminalJobs?: unknown
  terminalTtlMs?: unknown
}): RetentionPolicy {
  return {
    maxTerminalJobs: retentionOption(opts.maxTerminalJobs, DEFAULT_MAX_TERMINAL_JOBS),
    terminalTtlMs: retentionOption(opts.terminalTtlMs, DEFAULT_TERMINAL_TTL_MS),
  }
}

/**
 * Drop terminal records past the TTL or beyond the count cap, **in place** so every
 * reader and the store keep the same array. Queued/assigned/running records are never
 * candidates: they are the live work. Returns true when something was dropped.
 */
export function evictTerminalJobs(
  jobs: JobRecord[],
  policy: RetentionPolicy,
  now: number,
  isTerminal: (state: JobRecord['state']) => boolean,
): boolean {
  const terminal = jobs.filter((job) => isTerminal(job.state))
  if (terminal.length === 0) return false
  const keep = new Set<string>()
  terminal
    .slice()
    .sort((a, b) => retentionStamp(a) - retentionStamp(b))
    .reverse()
    .forEach((job, index) => {
      const expired = policy.terminalTtlMs > 0 && now - retentionStamp(job) > policy.terminalTtlMs
      if (index < policy.maxTerminalJobs && !expired) keep.add(job.id)
    })
  const before = jobs.length
  for (let index = jobs.length - 1; index >= 0; index--) {
    const job = jobs[index]
    if (isTerminal(job.state) && !keep.has(job.id)) jobs.splice(index, 1)
  }
  return jobs.length !== before
}
