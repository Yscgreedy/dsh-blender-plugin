import type { IncomingMessage, ServerResponse } from 'node:http'
import type { JobQueue } from '../../core/queue/manager.js'
import type { ReadBodyFn, RouteKitPort, StreamJsonFn } from './ports.js'

/** 这条路由能看见的引擎作业面（不引用 EngineSurface，闭包限制在 queue 子树）。 */
interface JobViewPort {
  start: (opts: Record<string, unknown>) => Record<string, unknown>
  status: (id: unknown) => Record<string, unknown>
  collect: (id: unknown, tail?: number) => Record<string, unknown>
  kill: (id: unknown) => Record<string, unknown>
  list: () => Array<Record<string, unknown>>
  wait: (id: unknown, timeoutMs?: number) => Promise<Record<string, unknown>>
}

interface JobRouteDeps extends RouteKitPort {
  engine: { job: JobViewPort }
  jobQueue: JobQueue
  readBody: ReadBodyFn
  streamJson: StreamJsonFn
}
import { errorCode, errorMessage, errorField } from '../../foundation/json.js'
import { JobSurface, callerFromHeaders } from '../../core/queue/handler.js'

/**
 * The queue surface behind /job: the only path that may create or retire a job.
 *
 * Ownership is decided by JobQueue (manager.ts), so this route never applies the write
 * lease: a job belongs to a caller, not to whoever holds the GUI lease.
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

/** Read-only ops still answered by execution/jobs (it owns the ledger recovery). */
const LEGACY_READ_OPS = new Set(['status', 'collect', 'list', 'wait'])

/**
 * 失败信封：透出结构化 code，并带上解析证据（input_missing 的 tried/bases 是"按哪些根找过"
 * 的唯一凭据，不能只留一句错误文本）。
 */
function jobFailure(e: unknown, op: string, lastError: string): Record<string, unknown> {
  return {
    ok: false,
    op: op,
    error: lastError,
    code: errorField(e, 'code') || errorCode(e) || null,
    evidence: errorField(e, 'evidence') || null,
  }
}

// HTTP 路由 /job：作业层
export function createJobRoutes(E: JobRouteDeps) {
  const { engine, json, pushRtt, readBody, stats, streamJson } = E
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

      // 写路径（start / kill）已收口到队列：旧协议走的是第二套作业引擎
      // （engine.job.start/kill，0 处归属校验），与 JobQueue 并存时"谁有权启停
      // 这个作业"有两个答案。宿主的所有提交都经 shared/queue-job.ts 带 surface。
      if (!LEGACY_READ_OPS.has(op)) {
        stats.job = (stats.job || 0) + 1
        json(res, 410, {
          ok: false,
          op: op,
          error: 'use_surface_queue',
          code: 'legacy_job_write_retired',
          fix:
            'POST /job 请带 {"surface":"queue"}（blender_run 与本地无头车道已自动携带）；' +
            'legacy 的 start / kill 已退役，只读的 status / collect / list / wait 仍可用',
        })
        return
      }

      // 只读视图：execution/jobs 同时持有磁盘台账与恢复逻辑（/host/jobs 是同一份数据的
      // 自省面）。队列的 store 不含 ledger，所以读面暂留两条，写面已单源。
      stats.job = (stats.job || 0) + 1
      if (op === 'wait') {
        await streamJson(res, async () => {
          try {
            const j = await engine.job.wait(
              payload.id,
              Number(payload.timeoutMs) || Number(payload.timeout_ms) || 120000,
            )
            return { ok: true, op: op, job: j }
          } catch (e) {
            stats.lastError = errorMessage(e)
            return jobFailure(e, op, stats.lastError)
          }
        })
        return
      }
      const t0j = Date.now() // v0.9.4：作业路由耗时进 rtt 分布（那种"偶发卡住"要看出趋势）
      try {
        if (op === 'collect') {
          json(res, 200, {
            ok: true,
            op: op,
            job: engine.job.collect(payload.id, Number(payload.tail) || 4000),
          })
          return
        }
        if (op === 'status') {
          json(res, 200, { ok: true, op: op, job: engine.job.status(payload.id) })
          return
        }
        json(res, 200, { ok: true, op: 'list', jobs: engine.job.list() })
      } catch (e) {
        stats.lastError = errorMessage(e)
        // 把 blender_exe_missing 等结构化 code 透出，工具层才能给配置指引而不是泛化 backend_error。
        json(res, 200, jobFailure(e, op, stats.lastError))
      } finally {
        pushRtt('job', Date.now() - t0j)
      }
      return
    },
  }
}
