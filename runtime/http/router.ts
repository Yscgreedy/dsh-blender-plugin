// HTTP 路由分发：注册表匹配 → 处理器；未命中 404，处理器抛错 500。
// 匹配顺序由 routes/index.mjs 的数组顺序决定（与拆分前 if 链顺序一致）。
import type { IncomingMessage, ServerResponse } from 'node:http'
import { REQ_COUNTS_MISS } from './config.js'
import { json } from './response.js'
import { errorDetail } from '../foundation/json.js'
import { callerFromRequest, runWithCaller } from './caller.js'
import { callerInstanceId } from './target.js'
import { runWithInstance } from '../transport/instance-target.js'
import type { SessionRegistry } from '../core/sessions/registry.js'
import { buildTraceRecord, runWithTrace, shouldTraceCall } from './trace.js'
import type { TraceCapture, TraceSink } from './trace.js'
import { buildV2TraceRecord, isNoisyJobPoll, shouldKeepRecord } from './trace-v2.js'

export interface RouteDef {
  method?: string | null
  paths?: string[]
  exact?: string
  prefix?: string
  fn: (req: IncomingMessage, res: ServerResponse, url: URL, p: string) => Promise<unknown> | unknown
}
export interface RouterDeps {
  HOST: string
  PORT: number
  /**
   * Diagnostics counter. The router passes a **canonical** key, never the raw
   * URL (#74): 404s collapse into the miss bucket and a prefix route counts under
   * its template, so dynamic path segments cannot grow the map forever.
   */
  bump: (p: string) => void
  routes: RouteDef[]
  /** Gateway 装配好的会话注册表：调用方会话 → 目标 Blender 实例。 */
  sessionRegistry?: SessionRegistry | null
  /**
   * Opt-in 会话调用分布统计写入器（#58）；未启用时为 null，零开销。
   *
   * 收 TraceSink 而不是 TraceRecorder：Gateway 会在面板切模式时把底层 recorder 换掉，
   * 交给路由器的始终是一个稳定对象（mode 现读、record 转发）。
   */
  trace?: TraceSink | null
}
async function runWithSink(
  sink: TraceSink | null | undefined,
  p: string,
  method: string,
  caller: ReturnType<typeof callerFromRequest>,
  target: string | null,
  registry: SessionRegistry | null,
  exec: () => Promise<unknown> | unknown,
): Promise<void> {
  if (!sink || !shouldTraceCall(p, caller)) {
    await exec()
    return
  }
  if (sink.resolveFor && sink.recordTo && caller) {
    const dispatch = sink.resolveFor(caller, registry)
    if (!dispatch) {
      await exec()
      return
    }
    const capMode = dispatch.policy.level === 'metrics' ? ('1' as const) : ('verbose' as const)
    const cap: TraceCapture = {
      t0: Date.now(),
      route: p,
      method,
      caller,
      instanceTarget: target,
      verbose: capMode === 'verbose',
      reqBytes: 0,
      respBytes: 0,
      reqMeta: null,
      respMeta: null,
      dispatch,
    }
    try {
      await runWithTrace(cap, exec)
    } finally {
      const built = buildV2TraceRecord(cap, dispatch.policy.level)
      if (
        !isNoisyJobPoll(cap, built.record) &&
        shouldKeepRecord(built.record, dispatch.policy.errorsOnly)
      ) {
        void sink.recordTo(dispatch, built.record, built.blobs)
      }
    }
    return
  }
  if (sink.mode === 'off') {
    await exec()
    return
  }
  const cap: TraceCapture = {
    t0: Date.now(),
    route: p,
    method,
    caller,
    instanceTarget: target,
    verbose: sink.mode === 'verbose',
    reqBytes: 0,
    respBytes: 0,
    reqMeta: null,
    respMeta: null,
  }
  try {
    await runWithTrace(cap, exec)
  } finally {
    void sink.record(buildTraceRecord(cap, sink.mode))
  }
}

export function createRouter(E: RouterDeps) {
  const routes = E.routes
  return async function router(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || '/', 'http://' + E.HOST + ':' + String(E.PORT))
    const p = url.pathname
    try {
      for (const r of routes) {
        if (r.method && req.method !== r.method) continue
        const matched = r.paths
          ? r.paths.indexOf(p) >= 0
          : p === r.exact || (r.prefix && p.startsWith(r.prefix))
        if (!matched) continue
        E.bump(r.exact ?? r.prefix ?? p)
        const caller = callerFromRequest(req)
        const target = callerInstanceId(caller, E.sessionRegistry ?? null)
        const exec = () =>
          runWithCaller(caller, () => runWithInstance(target, () => r.fn(req, res, url, p)))
        await runWithSink(
          E.trace,
          p,
          req.method || 'GET',
          caller,
          target,
          E.sessionRegistry ?? null,
          exec,
        )
        return
      }
      E.bump(REQ_COUNTS_MISS)
      json(res, 404, { ok: false, error: 'not found', path: p })
    } catch (e) {
      json(res, 500, { ok: false, error: errorDetail(e) })
    }
  }
}
