// 活跃 worker 会话的只读视图：name / state / target。
//
// Case 08（#31 PR1）：子代理默认 target="gui"，GUI 不可达时拿到的回执只提 GUI 与
// blender_job，而主代理其实已经在热无头 worker 上建好了场景（target="worker"）。
// worker 的句柄一直都在 Gateway 内存里（engine.worker.list() 的 WorkerRecord 快照），
// 缺的只是一个「只读、按 name/state/target 说出来」的投影。
//
// 本模块只做投影与文案：
//   · 不启动 / 停止 / 重启 / 等待任何 worker（那是 execution/workers 的事）；
//   · 不碰会话归属、写权限、py 锁或 human 锁（那是 session-lifecycle / write-authority 的事）。
// 真源仍是 execution/workers 的注册表；这里只吃它的快照，坏行一律跳过而不是抛错。

/** worker 行的一句话状态：ready=进程活着且已 hello；starting=进程在但还没 ready。 */
export type WorkerSessionState = 'ready' | 'starting'

/** 一行活跃 worker 会话：形状就是回执里 `available_workers` 的元素。 */
export interface WorkerSessionRow {
  name: string
  state: WorkerSessionState
  /** 可直接复制进 target= 的值（blender_session / blender_py / blender_tx / blender_see）。 */
  target: string
  alive: boolean
  ready: boolean
  pid: number | null
  port: number | null
  /** worker 当前打开的场景文件（null = factory startup / 未知）。 */
  file: string | null
  /** len(bpy.data.objects)；null = 未知，0 是合法值。 */
  objects: number | null
  last_error: string | null
}

function trimmed(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim()
}

/** 正整数或 null：worker 快照里的 pid/port/objects 缺省就是 null，不是 0。 */
function positiveOrNull(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function rowOf(raw: unknown): WorkerSessionRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const name = trimmed(rec.name)
  if (!name) return null
  const alive = rec.alive === true
  const ready = alive && rec.ready === true
  const objects = Number(rec.objects)
  return {
    name: name,
    state: ready ? 'ready' : 'starting',
    target: 'worker:' + name,
    alive: alive,
    ready: ready,
    pid: positiveOrNull(rec.pid),
    port: positiveOrNull(rec.port),
    file: trimmed(rec.file) || null,
    // 0 个对象是合法读数；字段缺失或不合法才是 null（未知）。
    objects: Number.isFinite(objects) && objects >= 0 && rec.objects !== null ? objects : null,
    last_error: trimmed(rec.lastError) || null,
  }
}

/**
 * 活跃 worker 会话（进程还活着的那些）按 name 去重后的只读列表。
 *
 * 只列 active：停掉的进程没有可共享的句柄，列出来只会把子代理引到死端口。
 * 同名两行（启动失败后重试留下的）保留 ready 的那条，ready 优先、其余按名字排序。
 */
export function activeWorkerSessions(records: unknown, limit = 8): WorkerSessionRow[] {
  if (!Array.isArray(records)) return []
  const byName = new Map<string, WorkerSessionRow>()
  for (const raw of records) {
    const row = rowOf(raw)
    if (!row || !row.alive) continue
    const prev = byName.get(row.name)
    if (!prev || (!prev.ready && row.ready)) byName.set(row.name, row)
  }
  const rows = [...byName.values()]
  rows.sort((a, b) => Number(b.ready) - Number(a.ready) || a.name.localeCompare(b.name))
  return rows.slice(0, Math.max(1, limit))
}

/** 一行一个活跃 worker，句尾就是可直接复制的 target。 */
export function workerReceiptLines(rows: readonly WorkerSessionRow[]): string[] {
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

export interface WorkerActivityHint {
  worker_activity: { starts: number; execs: number }
  worker_hint: string
}

/**
 * engine 侧没有 worker 注册表（它在 assembleEngine 之后才建），但 metrics 记得
 * 「本进程启动过/执行过 worker」。有这条计数就把切换提示说清楚；没有就返回 null，
 * 既有 addon-unreachable 回执逐字节不变。
 */
export function workerActivityHint(metrics: unknown): WorkerActivityHint | null {
  const rec = metrics && typeof metrics === 'object' ? (metrics as Record<string, unknown>) : {}
  const starts = Number(rec.workerStarts) || 0
  const execs = Number(rec.workerExecs) || 0
  if (!starts && !execs) return null
  return {
    worker_activity: { starts: starts, execs: execs },
    worker_hint:
      '本进程启动过热无头 worker（starts=' +
      String(starts) +
      ' / execs=' +
      String(execs) +
      '）：默认 target="gui" 只打 GUI 会话，同一场景请用 target="worker:<name>"（blender_session action="list" target="worker" 看名字）；只读巡检可 blender_op(op="audit_mesh", args={file:<场景>}) 走本地无头车道，不必退回 blender -b。',
  }
}
