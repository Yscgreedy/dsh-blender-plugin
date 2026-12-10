// 路由公共依赖类型（迁移）：类型声明集中于此，运行时行为零变化。
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EngineSurface } from '../../core/engine/types.js'
import type { HttpStats } from '../config.js'
import type { LeaseRec, LeaseView } from '../lease.js'
import type { SelectionStoreView } from '../host/index.js'
import type { TraceResolveContext } from '../../core/sessions/trace-policy.js'
import type { SessionRegistry } from '../../core/sessions/registry.js'
import type { JobQueue } from '../../core/queue/manager.js'

export type JsonFn = (res: ServerResponse, code: number, obj: unknown, origin?: unknown) => void
export type HostJsonFn = (res: ServerResponse, code: number, obj: unknown, origin?: unknown) => void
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
export type LeaseAcquireFn = (
  holder: unknown,
  ttlMs: unknown,
  force: unknown,
  scope?: unknown,
) =>
  { denied: true; holder: string | null; expiresInMs: number } | { granted: true; lease: LeaseView }

/** 路由工厂共同依赖（gateway/app.ts 组装的 E 对象）。 */
/**
 * The control-plane exit a session route may use (structurally the session route's
 * GatewayControl). Declared here instead of imported so routes/ does not add a type cycle.
 */
export interface GatewayControlPort {
  selfExit: boolean
  close: () => void
  pid: number
}

/**
 * The exact surface a route may read. No index signature: an undeclared field is a
 * compile error, so a dead or hand-added key cannot ride along unnoticed.
 */
export interface HttpRouteDeps {
  engine: EngineSurface
  /** Gateway 的 addon client（与 engine.status() 同一个对象）：addon 视图必须与 status 同源。 */
  addon?: unknown
  selectionStore: SelectionStoreView
  sessionRegistry: SessionRegistry
  jobQueue: JobQueue
  json: JsonFn
  hostJson: HostJsonFn
  hostErrText: (e: unknown) => string
  streamJson: StreamJsonFn
  readBody: ReadBodyFn
  writeGate: WriteGateFn
  leaseView: () => LeaseView
  leaseAcquire: LeaseAcquireFn
  releaseStaleLease: (why: unknown) => string | null
  LEASE: LeaseRec
  pushRtt: (kind: string, ms: unknown) => void
  stats: HttpStats
  PORT: number
  describeConfig: (over?: { httpPort?: number | string }) => Record<string, unknown>
  engineProvenance: (opts?: unknown) => unknown
  reqCounts: Map<string, number>
  rttView: () => Record<string, unknown>
  HOST: string
  /** Gateway owner id for the control plane (null when no owner file is written). */
  gatewayOwner: () => { hostId: string; pid: number; startedAt: number } | null
  /** Exit/close hooks for action=reload|shutdown; the process entry opens selfExit. */
  gatewayControl: GatewayControlPort
  /**
   * 面板的 trace 开关（可选）：读状态 + 就地换 recorder。
   * 缺省时 /lease?action=trace_panel 仍给配置文件的结论（wired=false），写入回 503。
   */
  traceControl?: {
    view: (ctx?: TraceResolveContext) => Record<string, unknown>
    set: (payload: Record<string, unknown>) => Record<string, unknown>
  } | null
}

export { objArg } from './ports.js'
