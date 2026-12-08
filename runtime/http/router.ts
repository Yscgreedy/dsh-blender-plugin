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
        // Bump only after a match, under the route's own template: `p` already comes
        // from a finite set for exact/paths routes, and a prefix route must count as
        // its prefix so `/preview/<token>` does not add a key per token.
        E.bump(r.exact ?? r.prefix ?? p)
        const caller = callerFromRequest(req)
        // 3.1 多实例：把"这次请求该驱动哪个 Blender"一次定下来（调用方会话的实例），
        // 否则 addon.send 省略 instanceId 时会报 ambiguity，plan op 直接变成死路。
        const target = callerInstanceId(caller, E.sessionRegistry ?? null)
        const exec = () =>
          runWithCaller(caller, () => runWithInstance(target, () => r.fn(req, res, url, p)))
        // 只记录模型调用：UI 轮询没有 x-dsh-* 头，宿主控制路径是 host-control，两者都不建 capture。
        if (!E.trace || E.trace.mode === 'off' || !shouldTraceCall(p, caller)) {
          await exec()
        } else {
          const cap: TraceCapture = {
            t0: Date.now(),
            route: p,
            method: req.method || 'GET',
            caller,
            instanceTarget: target,
            verbose: E.trace.mode === 'verbose',
            reqBytes: 0,
            respBytes: 0,
            reqMeta: null,
            respMeta: null,
          }
          try {
            await runWithTrace(cap, exec)
          } finally {
            void E.trace.record(buildTraceRecord(cap, E.trace.mode))
          }
        }
        return
      }
      E.bump(REQ_COUNTS_MISS)
      json(res, 404, { ok: false, error: 'not found', path: p })
    } catch (e) {
      json(res, 500, { ok: false, error: errorDetail(e) })
    }
  }
}
