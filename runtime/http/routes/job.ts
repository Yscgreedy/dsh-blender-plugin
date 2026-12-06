import type { IncomingMessage, ServerResponse } from 'node:http'
import { availabilityFailure } from '../../core/availability.js'
import type { JobQueue } from '../../core/queue/manager.js'
import type { ReadBodyFn, RouteKitPort, StreamJsonFn } from './ports.js'
import { JobSurface } from '../../core/queue/handler.js'
import { currentCaller } from '../caller.js'

/** 这条路由能看见的引擎面：队列（写+读）与队列自己的台账回退。 */
interface JobRouteDeps extends RouteKitPort {
  jobQueue: JobQueue
  readBody: ReadBodyFn
  streamJson: StreamJsonFn
}

/**
 * 无调用者身份的队列请求：fail-closed。
 *
 * 以前队列面自己从 headers 造调用方，缺头时补 unknown-host/unknown-session/unknown-agent ——
 * 同一个请求于是在 router（callerFromRequest → null）和队列面是两套语义：缺头的进程能在队列里
 * 占一个假 owner 的作业，也能读到别人作业的 status。现在全仓只有 caller.ts 一个解析器，
 * 缺头就是没有调用方，队列面整体拒绝（不 list、不 status、不 collect、不 cancel、不 submit）。
 */
function missingCallerFailure(op: string): Record<string, unknown> {
  const failure = availabilityFailure({
    code: 'caller_identity_required',
    stage: 'session',
    rootCause:
      'this /job queue request carries no caller identity, so job ownership cannot be decided (op=' +
      op +
      ')',
    fix:
      'send the DSH caller headers X-DSH-Host-Id / X-DSH-Session-Id / X-DSH-Agent-Id — blender_job ' +
      'and the local headless lane add them automatically; a raw /job call must add them itself ' +
      '(see src/host/exec-context.ts callerHeaders)',
    fallback: {
      kind: 'unavailable',
      summary:
        'the request was refused before the queue was touched; no job was submitted, read, collected, or canceled',
    },
    evidence: { route: '/job', surface: 'queue', op, caller: null },
  })
  return {
    ...(failure as unknown as Record<string, unknown>),
    error: failure.code,
    hint: failure.fix,
  }
}

async function handleQueueSurface(
  E: JobRouteDeps,
  res: ServerResponse,
  payload: Record<string, unknown>,
  op: string,
): Promise<boolean> {
  if (payload.surface !== 'queue') return false
  E.stats.job = (E.stats.job || 0) + 1
  // 唯一解析点在 router（caller.ts）：这里只取，不再从 headers 造第二套身份。
  const caller = currentCaller()
  if (!caller) {
    E.json(res, 400, missingCallerFailure(op))
    return true
  }
  const surface = new JobSurface(E.jobQueue)
  if (op === 'wait') await E.streamJson(res, () => surface.handle(caller, payload))
  else E.json(res, 200, await surface.handle(caller, payload))
  return true
}

/**
 * /job 的唯一入口。surface !== "queue" 的请求一律 410：
 *
 * - 写面（start/kill）在 3.3 已退役：那套宿主侧作业引擎是 0 处归属校验的第二实现。
 * - 读面（status/collect/list/wait）现在也退役：队列的 status 会回退到磁盘台账
 *   （JobQueue.ledgerStatus ← app.ts 注入的引擎作业状态查询），于是"重启后按 id 查状态"
 *   只有这一条路径，不再有两个答案。
 *
 * /host/jobs 仍是后端自省视图（读 execution/jobs），但它是给面板看的，不参与作业语义。
 */
export function createJobRoutes(E: JobRouteDeps) {
  const { json, readBody, stats } = E
  return {
    async job(req: IncomingMessage, res: ServerResponse, _url: URL, _p: string): Promise<void> {
      const raw = await readBody(req)
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(raw)
      } catch (e) {
        payload = {}
      }
      const op = String(payload.op || 'list')
      if (await handleQueueSurface(E, res, payload, op)) return
      stats.job = (stats.job || 0) + 1
      json(res, 410, {
        ok: false,
        op: op,
        error: 'use_surface_queue',
        code: 'legacy_job_surface_retired',
        fix:
          'POST /job 请带 {"surface":"queue"}（blender_job 与本地无头车道已自动携带）；' +
          'legacy 的 start/kill/status/collect/list/wait 已全部退役，' +
          '读面请用 {surface:"queue", op:"status"|"list"}（会自动回退到磁盘台账）',
      })
    },
  }
}
