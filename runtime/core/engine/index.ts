// engine 装配入口：类型定义 + createEngine 薄装配。
// createEngine 只把各工厂接到同一个 deps 对象上；业务实现位于 core/*、execution/*、transport/*。
// 对外 surface 覆盖工具 / 路由 / 指标 / 租约相关回执。
// job / worker 视图在此用结构化签名声明（6 + 13 个方法），不再用 ReturnType<typeof createXxxApi>：
// 那会把作业层与 worker 层整棵子树的类型闭包拖进每个 import EngineSurface 的路由。
import type { AddonClient as AddonClientType } from '../../transport/probes.js'

/** 通道侧指标：谁在写 / 忙不忙 / 队列多深（供 /status、/who 用） */
export interface EngineMetrics {
  [k: string]: unknown
  calls: number
  errors: number
  timeouts: number
  inflight: number
  lastCmd: string | null
  lastCmdAt: number | null
  lastOkAt: number | null
  lastError: string | null
  lastDiagnosis: unknown
  views: number
  headlessRuns: number
  lastHeadlessMs: number | null
  workerStarts: number
  workerExecs: number
  lastErrorAt: number | null
  aiPausedAt: number | null
}

/** 引擎 surface 上的作业视图（方法名与 server.mjs 兼容面一致）。 */
export interface JobView {
  start(opts?: Record<string, unknown>): Record<string, unknown>
  status(id: unknown): Record<string, unknown>
  collect(id: unknown, tail?: number): Record<string, unknown>
  kill(id: unknown): Record<string, unknown>
  list(): Array<Record<string, unknown>>
  wait(id: unknown, timeoutMs?: number): Promise<Record<string, unknown>>
}

/** 引擎 surface 上的 worker 视图。 */
export interface WorkerView {
  start(opts?: Record<string, unknown>, nameArg?: unknown): Promise<Record<string, unknown>>
  exec(
    code: string,
    timeoutMs?: number,
    purgePrefixes?: unknown,
    nameArg?: unknown,
    fileArg?: unknown,
    withDigest?: boolean,
  ): Promise<Record<string, unknown>>
  digest(nameArg?: unknown, fileArg?: unknown): Promise<Record<string, unknown>>
  see(spec: unknown, nameArg?: unknown): Promise<Record<string, unknown>>
  watch(spec: unknown, nameArg?: unknown): Promise<Record<string, unknown>>
  reset(nameArg?: unknown): Promise<Record<string, unknown>>
  /** checkpoint / revert / checkpoints （痛点8）: file-level undo inside the hot worker. */
  aux(op: string, spec: unknown, nameArg?: unknown): Promise<Record<string, unknown>>
  status(nameArg?: unknown): Promise<Record<string, unknown>>
  stop(nameArg?: unknown): Promise<Record<string, unknown>>
  restart(nameArg?: unknown, opts?: Record<string, unknown>): Promise<Record<string, unknown>>
  list(): Array<Record<string, unknown>>
  /** worker 注册表记录的只读快照（入参是 workers 自己的 WorkerRecord，这里按结构化记录收）。 */
  snapshot(record: Record<string, unknown>): Record<string, unknown>
  state(name: unknown): Record<string, unknown>
}

export interface EngineOptions {
  /** 3.1 Gateway: the only supported addon client; there is no direct TCP fallback. */
  addonClient?: AddonClientType
  [k: string]: unknown
}

/** 引擎公开面：http 层与脚本按能力名取用；多余字段经 index signature 保留 */
export interface EngineSurface {
  [k: string]: unknown
  addon: AddonClientType
  plan: (op: string, payload?: unknown) => Promise<unknown>
  txn: (op: string, payload?: unknown) => Promise<unknown>
  preset: (op: string, payload?: unknown) => Promise<unknown>
  worker: WorkerView
  job: JobView
  launchBlender: (o?: unknown) => unknown
  sceneEpoch: () => Promise<unknown>
  renderFlag: () => unknown
  headless: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>
  start: () => Promise<unknown>
  stop: () => unknown
  metrics: () => unknown
  protocol: () => Promise<unknown>
  doctor: (opts?: Record<string, unknown>) => Promise<unknown>
  status: (opts?: Record<string, unknown>) => Promise<unknown>
  act: (code: unknown, timeoutMs?: number, file?: unknown, scope?: unknown) => Promise<unknown>
  cmd: (name: unknown, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>
  commands: () => Promise<unknown>
  loopStart: (spec: unknown) => Promise<unknown>
  loopStatus: (history?: number) => Promise<unknown>
  loopStop: () => Promise<unknown>
  loopBench: (iterations?: number) => Promise<unknown>
  loopBoard: (limit?: number, groups?: boolean) => Promise<unknown>
  loopExport: (opts?: Record<string, unknown>) => Promise<unknown>
  loopHelp: () => Promise<unknown>
  frameArea: (areaIndex?: number) => Promise<unknown>
  perf: (op: string, payload?: unknown) => Promise<unknown>
  opt: (op: string, payload?: unknown) => Promise<unknown>
  frame: (maxSize?: number) => Promise<unknown>
  view: (spec?: Record<string, unknown>) => Promise<unknown>
  hostSceneItems: (spec?: Record<string, unknown>) => Promise<unknown>
}

import { assembleEngine, createEngineContext } from './assemble.js'

/**
 * 装配引擎。参数只有 opts.address（addon 地址覆盖）。
 * 这里不实现任何业务；只负责把各个工厂接到同一个 deps 对象上，
 * 保证闭包共享同一份 addon / metrics / ledger / jobs。
 */

export function createEngine(opts: EngineOptions = {}): EngineSurface {
  const ctx = createEngineContext(opts)
  const { surface, trajectory } = assembleEngine(ctx)
  return trajectory.withTrajectory(surface) as EngineSurface
}
