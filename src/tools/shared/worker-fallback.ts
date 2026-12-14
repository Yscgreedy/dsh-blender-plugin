/**
 * GUI 面不可达时的 worker 引导回执（Case 08 / #31 PR1）。
 *
 * 现场：只读子代理默认 target="gui"，GUI 不可达时回执只说「没有 ready 会话 / 没有 addon」，
 * 而主代理其实已经在热无头 worker 上建好了场景（target="worker"）。子代理于是退回
 * `blender -b` 做文件级只读校验 —— 本文件要消掉的就是这一次回退。
 *
 * 分层：transport（runtime/transport/addon-ws.ts 的 no_addon）只保留现状文案，不认识会话表；
 * worker 名单是 Gateway 的只读数据（POST /worker op=list，READ_ONLY_OPS 里有 list），
 * 所以在这里（工具回执组装层）附上 available_workers 与可复制的 target="worker:<name>"。
 *
 * 归属：工具层共享回执（op 与 inspect 共用）；形状对齐 runtime 侧
 * runtime/core/sessions/worker-catalog.ts 的只读投影。
 */
import { asRecord, text } from '../../contracts/dynamic.js'
import { backendPost } from '../../host/http.js'
import { withFailureEvidence } from '../errors.js'
import type { ToolFailure } from '../errors.js'

const LF = String.fromCharCode(10)
/** 只读名单：最多等 5 s，超时就当"没有 worker"，不把失败回执拖成第二次故障。 */
const LIST_TIMEOUT_MS = 5000
/** 只给「GUI 面不可用」的失败加 worker 引导；参数错、门禁拒绝、作业失败不掺沙。 */
const GUI_UNREACHABLE = new Set(['session_required', 'addon_unreachable', 'backend_error'])
/** 回执里最多列几个 worker：名字是给人复制的，不是全量清单（全量看 op=list）。 */
const MAX_ROWS = 8

/** 一行活跃 worker：形状对齐 runtime/core/sessions/worker-catalog.ts 的 WorkerSessionRow。 */
export interface WorkerRow {
  name: string
  state: 'ready' | 'starting'
  target: string
  file: string | null
  objects: number | null
  pid: number | null
  port: number | null
}

function trimmed(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim()
}

function positiveOrNull(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** /worker op=list 的 workers 快照 → 活跃行（alive=true），同名只留 ready 的那条。 */
export function workerRowsFrom(workers: unknown): WorkerRow[] {
  if (!Array.isArray(workers)) return []
  const byName = new Map<string, WorkerRow>()
  for (const raw of workers) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const name = trimmed(rec.name)
    if (!name || rec.alive !== true) continue
    const ready = rec.ready === true
    const objects = Number(rec.objects)
    const row: WorkerRow = {
      name: name,
      state: ready ? 'ready' : 'starting',
      target: 'worker:' + name,
      file: trimmed(rec.file) || null,
      // 0 个对象是合法读数；字段缺失或不合法才是 null（未知）。
      objects: Number.isFinite(objects) && objects >= 0 && rec.objects !== null ? objects : null,
      pid: positiveOrNull(rec.pid),
      port: positiveOrNull(rec.port),
    }
    const prev = byName.get(name)
    // 同名两行（启动失败后重试留下的）保留 ready 的那条。
    if (!prev || (prev.state !== 'ready' && row.state === 'ready')) byName.set(name, row)
  }
  const rows = [...byName.values()]
  rows.sort(
    (a, b) =>
      Number(b.state === 'ready') - Number(a.state === 'ready') || a.name.localeCompare(b.name),
  )
  return rows.slice(0, MAX_ROWS)
}

/** 回执正文：一行一个活跃 worker，句尾就是可直接复制的 target。 */
export function workerFallbackLines(rows: readonly WorkerRow[]): string[] {
  if (!rows.length) return []
  const first = rows[0]
  const lines = [
    'available_workers: ' +
      String(rows.length) +
      ' 个活跃热无头 worker（默认 target="gui" 只打 GUI 会话）',
  ]
  for (const row of rows) {
    const facts = [row.state, 'target="' + row.target + '"']
    if (row.file) facts.push('file=' + row.file)
    if (row.objects !== null) facts.push('objects=' + String(row.objects))
    if (row.pid !== null) facts.push('pid=' + String(row.pid))
    lines.push('· ' + row.name + ' · ' + facts.join(' · '))
  }
  lines.push(
    '只读巡检（切换后不需要 GUI）：blender_session(action="status", target="' +
      first.target +
      '") / blender_tx(op="list", target="' +
      first.target +
      '")',
    '文件级只读：blender_op(op="audit_mesh", args={file:"' +
      String(first.file || '<场景 .blend>') +
      '"}) 走本地无头车道（另起无头进程，不抢 GUI，也不必手写 blender -b）',
    'blender_inspect 的 addon 命令仍要 GUI；bpy_api_lookup 可加 force_headless=true 走无头探针',
  )
  return lines
}

/** Gateway 的只读 worker 名单；任何失败都回空数组（诊断不能变成第二次故障）。 */
async function listWorkers(port: number): Promise<WorkerRow[]> {
  try {
    const body = await backendPost(
      port,
      '/worker',
      { op: 'list', name: 'default', isolated: true },
      LIST_TIMEOUT_MS,
    )
    if (body.ok !== true) return []
    return workerRowsFrom(asRecord(body.result).workers)
  } catch {
    return []
  }
}

/**
 * 给「GUI 不可达」的工具失败补上 available_workers + 可直接复制的 target。
 *
 * 只动失败回执；成功回执、别的错误码、以及"查不到活跃 worker"的现场一律原样返回
 * （不把一次 0 结果变成新错误，也不给没有 worker 的现场加噪声）。
 */
export async function withWorkerFallback<T>(port: number, out: T): Promise<T | ToolFailure> {
  const envelope = asRecord(asRecord(out).envelope)
  const code = text(asRecord(envelope.error).code)
  if (!code || !GUI_UNREACHABLE.has(code)) return out
  const rows = await listWorkers(port)
  if (!rows.length) return out
  const failure = out as unknown as ToolFailure
  const withWorkers = withFailureEvidence(failure, {
    available_workers: rows,
    worker_targets: rows.map((row) => row.target),
  })
  // 顶层同名键：子代理与脚本不用先解 evidence 就能拿到名单。
  asRecord(withWorkers.envelope).available_workers = rows
  withWorkers.text = text(withWorkers.text) + LF + workerFallbackLines(rows).join(LF)
  return withWorkers
}
