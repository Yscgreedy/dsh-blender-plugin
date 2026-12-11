// /host 路由处理器
import type { IncomingMessage, ServerResponse } from 'node:http'
import { hostCorsHeaders } from '../response.js'
import { trimJob, clampIntParam } from '../jobs.js'
import { handleSceneItems, hostStateView } from './scene-items.js'
import type { HostRoutesDeps } from './index.js'

async function handleHostJobs(
  E: HostRoutesDeps,
  url: URL,
  res: ServerResponse,
  origin: unknown,
): Promise<void> {
  const { engine, hostJson } = E
  const limit = clampIntParam(url.searchParams.get('limit'), 20, 1, 100)
  let all: Array<Record<string, unknown>>
  try {
    all = engine.job.list() || []
  } catch (e) {
    all = []
  }
  const trimmed = all.map(trimJob)
  // running 在前；其余按耗时倒序（契约 §8.3）
  trimmed.sort(
    (a, b) =>
      (b.status === 'running' ? 1 : 0) - (a.status === 'running' ? 1 : 0) ||
      (Number(b.ms) || 0) - (Number(a.ms) || 0),
  )
  const running = trimmed.filter((j) => j.status === 'running').length
  hostJson(
    res,
    200,
    { ok: true, jobs: trimmed.slice(0, limit), running: running, total: trimmed.length },
    origin,
  )
}

async function handleHostJobsLog(
  E: HostRoutesDeps,
  url: URL,
  res: ServerResponse,
  origin: unknown,
): Promise<void> {
  const { engine, hostJson } = E
  const id = String(url.searchParams.get('id') || '')
  const tail = clampIntParam(url.searchParams.get('tail'), 8000, 1, 200000)
  let snap: Record<string, unknown> | null
  try {
    snap = engine.job.collect(id, tail)
  } catch (e) {
    snap = null
  }
  // engine.job.collect 对不存在的 id 回 {status:'unknown', ok:false}（不是 null）⇒ 这里归一成明确的失败态
  if (!snap || snap.status === 'unknown' || snap.ok === false) {
    hostJson(
      res,
      200,
      { ok: false, id: id, error: 'unknown_job', stdout: null, stderr: null, job: null },
      origin,
    )
    return
  }
  hostJson(
    res,
    200,
    {
      ok: true,
      id: id,
      stdout: snap.stdoutTail === undefined ? null : snap.stdoutTail,
      stderr: snap.stderrTail === undefined ? null : snap.stderrTail,
      job: trimJob(snap),
    },
    origin,
  )
}

export async function handleHost(
  E: HostRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  p: string,
): Promise<void> {
  const { hostJson } = E
  const origin: unknown = req.headers.origin || null
  // §1.1 CORS 预检：204 空体
  if (req.method === 'OPTIONS') {
    res.writeHead(204, hostCorsHeaders(origin))
    res.end()
    return
  }
  // §1.6 @ 提及数据源
  if (req.method === 'GET' && p === '/host/scene-items') {
    await handleSceneItems(E, url, res, origin)
    return
  }
  // §8.3 headless 作业区（只读：只读后端已有的 engine.job 台账，零 Blender 往返）
  if (req.method === 'GET' && p === '/host/jobs') {
    await handleHostJobs(E, url, res, origin)
    return
  }
  if (req.method === 'GET' && p === '/host/jobs/log') {
    await handleHostJobsLog(E, url, res, origin)
    return
  }
  // v2.6.1：通道 / 租约 / 渲染 / 作业 / AI 暂停一次给全（零 Blender 往返）
  if (req.method === 'GET' && p === '/host/state') {
    hostJson(res, 200, hostStateView(E), origin)
    return
  }
  hostJson(res, 404, { ok: false, error: 'not found', path: p }, origin)
}
