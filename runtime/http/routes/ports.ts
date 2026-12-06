// Route ports: the exact surface each route may see.
//
// Why not share HttpRouteDeps: it references EngineSurface / SessionRegistry / JobQueue /
// SelectionStoreView, so every route's *type* closure equals the whole backend (169 of 306
// files at the time of the audit). Thin routes declare the minimal shape here and import only
// this module.
//
// This file must not import deps.ts or anything under the engine, execution or gateway layers.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HttpStats } from '../config.js'

export type JsonFn = (res: ServerResponse, code: number, obj: unknown, origin?: unknown) => void
export type StreamJsonFn = (
  res: ServerResponse,
  producer: () => Promise<unknown>,
  hbMs?: number,
) => Promise<unknown>
export type ReadBodyFn = (req: IncomingMessage, limit?: number) => Promise<string>
export type WriteGateFn = (
  path: string,
  payload?: Record<string, unknown> | null,
) => Record<string, unknown> | null

/** JSON 对象的边界解析：非对象一律当空对象（与旧 JS 的 `payload.x` 读取等价）。 */
export function objArg(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

/** What every route needs regardless of what it does. */
export interface RouteKitPort {
  json: JsonFn
  stats: HttpStats
  pushRtt: (kind: string, ms: unknown) => void
}

export interface FrameEnginePort {
  frame: (size?: number) => Promise<unknown>
  frameArea: (areaIndex?: number) => Promise<unknown>
}

export interface ViewEnginePort {
  view: (payload: Record<string, unknown>) => Promise<unknown>
}

export interface HeadlessEnginePort {
  headless: (payload?: Record<string, unknown>) => Promise<Record<string, unknown>>
}

export type FrameRouteDeps = RouteKitPort & { engine: FrameEnginePort }
export type ViewRouteDeps = RouteKitPort & {
  engine: ViewEnginePort
  readBody: ReadBodyFn
}
export type HeadlessRouteDeps = RouteKitPort & {
  engine: HeadlessEnginePort
  readBody: ReadBodyFn
  streamJson: StreamJsonFn
  writeGate: WriteGateFn
}
export interface LoopEnginePort {
  loopStart: (spec: unknown) => Promise<unknown>
  loopStatus: (history?: number) => Promise<unknown>
  loopStop: () => Promise<unknown>
  loopBench: (iterations?: number) => Promise<unknown>
  loopBoard: (limit?: number, groups?: boolean) => Promise<unknown>
  loopExport: (opts?: Record<string, unknown>) => Promise<unknown>
  loopHelp: () => Promise<unknown>
}

export interface PerfEnginePort {
  perf: (op: string, payload?: unknown) => Promise<unknown>
}

export interface OptEnginePort {
  opt: (op: string, payload?: unknown) => Promise<unknown>
}

export interface PresetEnginePort {
  preset: (op: string, payload?: unknown) => Promise<unknown>
}

export interface TxnEnginePort {
  txn: (op: string, payload?: unknown) => Promise<unknown>
}

/** 写路由的公共面：kit + 自己的引擎能力 + 读体 + 写门。 */
export type WriteRouteDeps<Engine> = RouteKitPort & {
  engine: Engine
  readBody: ReadBodyFn
  writeGate: WriteGateFn
}

export type LoopRouteDeps = WriteRouteDeps<LoopEnginePort>
export type PerfRouteDeps = WriteRouteDeps<PerfEnginePort>
export type OptRouteDeps = WriteRouteDeps<OptEnginePort>
export type PresetRouteDeps = WriteRouteDeps<PresetEnginePort> & { streamJson: StreamJsonFn }
export type TxnRouteDeps = WriteRouteDeps<TxnEnginePort> & { streamJson: StreamJsonFn }
/** /plan 只需要注册表的两个能力：实例表与单会话归属视图（结构化声明，不引用 SessionRegistry）。 */
export interface PlanSessionPort {
  readyInstanceIds: () => string[]
  sessionInfo: (c: never, instanceId?: string | null) => Record<string, unknown> | null
}

export interface PlanEnginePort {
  plan: (op: string, payload?: unknown) => Promise<unknown>
}

export type PlanRouteDeps = WriteRouteDeps<PlanEnginePort> & {
  sessionRegistry?: PlanSessionPort | null
}
