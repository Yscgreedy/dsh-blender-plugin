import type { IncomingMessage, ServerResponse } from 'node:http'
import type { JobQueue } from '../../core/queue/manager.js'
import type { ReadBodyFn, RouteKitPort, StreamJsonFn } from './ports.js'
import { JobSurface, callerFromHeaders } from '../../core/queue/handler.js'

/** 这条路由能看见的引擎面：队列（写+读）与队列自己的台账回退。 */
interface JobRouteDeps extends RouteKitPort {
  jobQueue: JobQueue
  readBody: ReadBodyFn
  streamJson: StreamJsonFn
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
async function handleQueueSurface(
  E: JobRouteDeps,
  req: IncomingMessage,
  res: ServerResponse,
  payload: Record<string, unknown>,
  op: string,
): Promise<boolean> {
  if (payload.surface !== 'queue') return false
  const surface = new JobSurface(E.jobQueue)
  const caller = callerFromHeaders(req.headers)
  E.stats.job = (E.stats.job || 0) + 1
  if (op === 'wait') await E.streamJson(res, () => surface.handle(caller, payload))
  else E.json(res, 200, await surface.handle(caller, payload))
  return true
}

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
      if (await handleQueueSurface(E, req, res, payload, op)) return
      stats.job = (stats.job || 0) + 1
      json(res, 410, {
        ok: false,
        op: op,
        error: 'use_surface_queue',
        code: 'legacy_job_surface_retired',
        fix:
          'POST /job 请带 {"surface":"queue"}（blender_run 与本地无头车道已自动携带）；' +
          'legacy 的 start/kill/status/collect/list/wait 已全部退役，' +
          '读面请用 {surface:"queue", op:"status"|"list"}（会自动回退到磁盘台账）',
      })
    },
  }
}
