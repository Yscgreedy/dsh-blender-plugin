// Opt-in Gateway session call trace recorder (Issue #58 / #49).
//
// Zero disk IO and zero overhead when disabled (DSH_BLENDER_TRACE unset / off).
// When enabled ('1' = metadata only, 'verbose' = metadata + redacted short preview),
// appends one sanitized JSONL record per Gateway HTTP call under:
//   <workDir>/trace/<YYYY-MM-DD>_<dshSessionId>.jsonl
// Write failures are strictly fail-open so tracing never disrupts live calls.

import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { CallerIdentity } from '../core/sessions/types.js'
import { isRecord } from '../foundation/json.js'

export type TraceMode = 'off' | '1' | 'verbose'

/**
 * 纯轮询路由：DSH 面板以 ~10 Hz 拉 /host/selection/latest 取选择集，它不是建模调用。
 * 记进来会把工具分布和磁盘体积一起淹没（实测占单次会话记录数 94%），所以在路由出口直接跳过。
 * 只做精确匹配：前缀匹配会把未来同前缀的真实路由一起吞掉。
 */
export const TRACE_SKIP_ROUTES: readonly string[] = ['/host/selection/latest']
const TRACE_SKIP_ROUTE_SET = new Set(TRACE_SKIP_ROUTES)

/** 宿主控制身份（reload / drain / 看护），不是模型调用；见 src/host/backend/drain.ts controlHeaders(). */
const HOST_CONTROL_IDS = new Set(['host-control'])

/** 单个 JSONL 文件的上限；满后滚动为 `<name>.1.jsonl`（同会话最多保留当前 + 上一份）。 */
export const TRACE_MAX_FILE_BYTES = 8 * 1024 * 1024

/**
 * 一次调用是否值得写 trace：只有带真实 agent 身份的模型调用才算。
 * UI 轮询（/health、/lease、/host/*）没有 x-dsh-* 头，宿主控制路径用 host-control，
 * 两者都不是"模型调用的操作"，直接跳过（不建 capture，也不采请求/响应体）。
 */
export function shouldTraceCall(route: string, caller: CallerIdentity | null): boolean {
  if (TRACE_SKIP_ROUTE_SET.has(route)) return false
  if (!caller) return false
  return !HOST_CONTROL_IDS.has(caller.agentId) && !HOST_CONTROL_IDS.has(caller.dshSessionId)
}

export interface TraceRecord {
  ts: string
  session: string
  caller: string
  tool: string
  route: string
  target: string | null
  op: string | null
  ir_ops: string[] | null
  lang: 'py' | 'js' | 'recipe' | null
  ms: number
  ok: boolean
  verdict: string | null
  error_code: string | null
  alias_or_typo_hits: string[]
  warns: string[]
  code_chars: number | null
  code_lines: number | null
  req_bytes: number
  resp_bytes: number
  code_preview?: string | null
}

export interface TraceCapture {
  t0: number
  route: string
  method: string
  caller: CallerIdentity | null
  instanceTarget: string | null
  verbose: boolean
  reqBytes: number
  respBytes: number
  reqMeta: RequestTraceMeta | null
  respMeta: ResponseTraceMeta | null
}

interface RequestTraceMeta {
  target: string | null
  op: string | null
  irOps: string[] | null
  lang: 'py' | 'js' | 'recipe' | null
  codeChars: number | null
  codeLines: number | null
  codePreview: string | null
}

interface ResponseTraceMeta {
  ok: boolean
  verdict: string | null
  errorCode: string | null
  aliasOrTypoHits: string[]
  warns: string[]
}

export interface TraceRecorderOptions {
  mode: TraceMode
  workDir: string
  now?: () => Date
  appendFile?: (filePath: string, line: string) => Promise<void>
  /** 单文件字节上限（默认 TRACE_MAX_FILE_BYTES）；测试用小值验证滚动。 */
  maxFileBytes?: number
}

/** 路由器只需要这三个成员：模式、记录、冲刷（面板换 recorder 时由一个可换的槽位实现）。 */
export interface TraceSink {
  readonly mode: TraceMode
  record(entry: TraceRecord): Promise<void>
  flush(): Promise<void>
}

export interface TraceRecorder extends TraceSink {
  /** 当前生效模式：装配时的 CFG.trace 或面板改写后的值（见 setMode）。 */
  readonly mode: TraceMode
  readonly traceDir: string
  record(entry: TraceRecord): Promise<void>
  flush(): Promise<void>
  /**
   * 运行期切模式（面板的 trace 开关走这一条）。
   *
   * 只在**已经开着**的写入器上调用：`off → 1` 需要重新构造（createTraceRecorder 返回 null），
   * 由 Gateway 换掉整个 recorder；这里负责 1 ↔ verbose 与 1 → off 的即时生效。
   * 切到 off 后不再落盘（进程内已排队的行仍会写完），切回来不需要重启。
   */
  setMode(mode: TraceMode): void
}

const TRACE_CTX = new AsyncLocalStorage<TraceCapture>()

const SECRET_PATTERNS: readonly RegExp[] = [
  /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*['"]?[^\s'",;}{]+/gi,
]

const ROUTE_TOOL_MAP: Record<string, string> = {
  '/plan': 'blender_op',
  '/loop': 'blender_op',
  '/opt': 'blender_op',
  '/preset': 'blender_op',
  '/act': 'blender_py',
  '/view': 'blender_see',
  '/frame.png': 'blender_see',
  '/job': 'blender_job',
  '/headless': 'blender_job',
  '/worker': 'blender_py',
  '/perf': 'blender_job',
  '/lease': 'blender_session',
  '/release': 'blender_session',
  '/launch': 'blender_session',
  '/who': 'blender_session',
  '/doctor': 'blender_session',
  '/status': 'blender_session',
  '/health': 'blender_session',
  '/txn': 'blender_tx',
  '/commands': 'blender_inspect',
  '/cmd': 'blender_inspect',
  '/eval': 'blender_eval',
}

export function parseTraceMode(raw: string | null | undefined): TraceMode {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
  if (!s || s === '0' || s === 'false' || s === 'off') return 'off'
  if (s === 'verbose') return 'verbose'
  if (s === '1' || s === 'true' || s === 'on') return '1'
  return 'off'
}

export function redactText(input: string, maxLen = 200): string {
  let out = String(input)
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]')
  }
  out = out.replace(/\s+/g, ' ').trim()
  return out.length > maxLen ? out.slice(0, maxLen) + '...' : out
}

export function sanitizeSessionId(raw: string | null | undefined): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
  return cleaned ? cleaned.slice(0, 80) : 'anonymous'
}

export function countCodeStats(code: string): { chars: number; lines: number } {
  const lines = code.split(/\r?\n/).filter((line) => line.trim().length > 0).length
  return { chars: code.length, lines }
}

function extractIrOps(payload: Record<string, unknown>): string[] | null {
  if (Array.isArray(payload.ir_ops)) {
    const items = payload.ir_ops.map((x) => String(x || '').trim()).filter(Boolean)
    return items.length ? items.slice(0, 64) : null
  }
  const recipe = payload.recipe
  if (Array.isArray(recipe)) {
    const ops = recipe
      .map((step) => (isRecord(step) && typeof step.op === 'string' ? step.op.trim() : ''))
      .filter(Boolean)
    return ops.length ? ops.slice(0, 64) : null
  }
  if (isRecord(recipe) && Array.isArray(recipe.ops)) {
    const ops = recipe.ops
      .map((step) => (isRecord(step) && typeof step.op === 'string' ? step.op.trim() : ''))
      .filter(Boolean)
    return ops.length ? ops.slice(0, 64) : null
  }
  return null
}

function extractCodePayload(
  route: string,
  payload: Record<string, unknown>,
): { text: string | null; lang: 'py' | 'js' | 'recipe' | null } {
  const explicitLang = typeof payload.lang === 'string' ? payload.lang.trim().toLowerCase() : ''
  if (payload.recipe !== undefined && payload.recipe !== null) {
    const serialized =
      typeof payload.recipe === 'string' ? payload.recipe : JSON.stringify(payload.recipe)
    return { text: serialized, lang: 'recipe' }
  }
  const rawCode =
    typeof payload.code === 'string'
      ? payload.code
      : typeof payload.script === 'string'
        ? payload.script
        : null
  if (rawCode !== null) {
    if (explicitLang === 'js') return { text: rawCode, lang: 'js' }
    if (explicitLang === 'py') return { text: rawCode, lang: 'py' }
    if (route === '/eval') return { text: rawCode, lang: 'js' }
    return { text: rawCode, lang: 'py' }
  }
  return { text: null, lang: null }
}

function inferTarget(
  route: string,
  payload: Record<string, unknown>,
  instanceTarget: string | null,
): string | null {
  if (typeof payload.target === 'string' && payload.target.trim()) return payload.target.trim()
  if (route === '/worker') {
    const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : ''
    return name ? 'worker:' + name : 'worker'
  }
  if (route === '/headless') return 'headless'
  if (route === '/job') {
    const kind = typeof payload.kind === 'string' && payload.kind.trim() ? payload.kind.trim() : ''
    return kind || 'queue'
  }
  const explicitInst = String(payload.instance_id ?? payload.instanceId ?? '').trim()
  if (explicitInst) return 'gui:' + explicitInst
  return instanceTarget ? 'gui:' + instanceTarget : 'gui'
}

export function extractRequestMeta(
  route: string,
  rawBody: string,
  instanceTarget: string | null,
  verbose: boolean,
): RequestTraceMeta {
  let payload: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(rawBody)
    if (isRecord(parsed)) payload = parsed
  } catch {
    /* non-JSON request body */
  }
  const op =
    typeof payload.op === 'string' && payload.op.trim()
      ? payload.op.trim()
      : typeof payload.action === 'string' && payload.action.trim()
        ? payload.action.trim()
        : typeof payload.cmd === 'string' && payload.cmd.trim()
          ? payload.cmd.trim()
          : null
  const { text, lang } = extractCodePayload(route, payload)
  const stats = text !== null ? countCodeStats(text) : null
  return {
    target: inferTarget(route, payload, instanceTarget),
    op,
    irOps: extractIrOps(payload),
    lang,
    codeChars: stats ? stats.chars : null,
    codeLines: stats ? stats.lines : null,
    codePreview: verbose && text !== null ? redactText(text, 200) : null,
  }
}

function collectStringArray(raw: unknown, maxItems = 12): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(redactText(item, 120))
    } else if (isRecord(item) && typeof item.message === 'string' && item.message.trim()) {
      out.push(redactText(item.message, 120))
    }
    if (out.length >= maxItems) break
  }
  return out
}

function pickErrorCode(
  obj: Record<string, unknown>,
  inner: Record<string, unknown> | null,
): string | null {
  const candidates = [
    obj.error_code,
    obj.code,
    inner?.error_code,
    inner?.code,
    isRecord(obj.error) ? obj.error.code : null,
    isRecord(inner?.error) ? inner.error.code : null,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return redactText(c, 80)
  }
  if (obj.ok === false && typeof obj.error === 'string' && obj.error.trim()) {
    return redactText(obj.error, 80)
  }
  return null
}

function collectAliasHits(
  obj: Record<string, unknown>,
  inner: Record<string, unknown> | null,
): string[] {
  const hits: string[] = []
  const add = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) hits.push(redactText(val, 80))
    else if (Array.isArray(val)) {
      for (const v of val) {
        if (typeof v === 'string' && v.trim()) hits.push(redactText(v, 80))
      }
    }
  }
  add(obj.did_you_mean)
  add(obj.alias_or_typo_hits)
  add(inner?.did_you_mean)
  add(inner?.alias_or_typo_hits)
  return [...new Set(hits)].slice(0, 12)
}

export function extractResponseMeta(obj: unknown): ResponseTraceMeta {
  if (!isRecord(obj)) {
    return { ok: true, verdict: null, errorCode: null, aliasOrTypoHits: [], warns: [] }
  }
  const inner = isRecord(obj.result) ? obj.result : null
  const ok = obj.ok !== false && inner?.ok !== false
  const verdictRaw = obj.verdict ?? inner?.verdict
  const verdict = typeof verdictRaw === 'string' && verdictRaw.trim() ? verdictRaw.trim() : null
  const warns = [
    ...collectStringArray(obj.warnings),
    ...collectStringArray(obj.warns),
    ...collectStringArray(inner?.warnings),
    ...collectStringArray(inner?.warns),
  ].slice(0, 12)
  return {
    ok,
    verdict,
    errorCode: pickErrorCode(obj, inner),
    aliasOrTypoHits: collectAliasHits(obj, inner),
    warns,
  }
}

const WORKER_OP_TOOL_MAP: Record<string, string> = {
  see: 'blender_see',
  watch: 'blender_see',
  checkpoint: 'blender_tx',
  revert: 'blender_tx',
  checkpoints: 'blender_tx',
  start: 'blender_session',
  stop: 'blender_session',
  restart: 'blender_session',
  status: 'blender_session',
  list: 'blender_session',
  reset: 'blender_session',
  relocate: 'blender_session',
  exec: 'blender_py',
  digest: 'blender_py',
}

export function mapRouteToTool(route: string, op?: string | null): string {
  if (route === '/worker' && op && WORKER_OP_TOOL_MAP[op]) {
    return WORKER_OP_TOOL_MAP[op]
  }
  return ROUTE_TOOL_MAP[route] || route
}

export function currentTrace(): TraceCapture | null {
  return TRACE_CTX.getStore() || null
}

export function runWithTrace<T>(capture: TraceCapture, fn: () => T): T {
  return TRACE_CTX.run(capture, fn)
}

export function recordTraceRequestBody(raw: string, explicit?: TraceCapture | null): void {
  const cap = explicit ?? TRACE_CTX.getStore()
  if (!cap) return
  cap.reqBytes += Buffer.byteLength(raw, 'utf8')
  cap.reqMeta = extractRequestMeta(cap.route, raw, cap.instanceTarget, cap.verbose)
}

export function recordTraceResponse(obj: unknown, serialized?: string): void {
  const cap = TRACE_CTX.getStore()
  if (!cap) return
  if (typeof serialized === 'string') {
    cap.respBytes += Buffer.byteLength(serialized, 'utf8')
  } else {
    try {
      cap.respBytes += Buffer.byteLength(JSON.stringify(obj) || '', 'utf8')
    } catch {
      /* ignore */
    }
  }
  cap.respMeta = extractResponseMeta(obj)
}

export function buildTraceRecord(
  cap: TraceCapture,
  mode: TraceMode,
  now: Date = new Date(),
): TraceRecord {
  const caller = cap.caller
  const session = sanitizeSessionId(caller?.dshSessionId)
  const callerLabel = caller ? `${caller.agentId}(${caller.role})` : 'anonymous'
  const req = cap.reqMeta
  const resp = cap.respMeta
  const rec: TraceRecord = {
    ts: now.toISOString(),
    session,
    caller: callerLabel,
    tool: mapRouteToTool(cap.route, req?.op),
    route: cap.route,
    target: req?.target ?? (cap.instanceTarget ? 'gui:' + cap.instanceTarget : null),
    op: req?.op ?? null,
    ir_ops: req?.irOps ?? null,
    lang: req?.lang ?? null,
    ms: Math.max(0, now.getTime() - cap.t0),
    ok: resp ? resp.ok : true,
    verdict: resp?.verdict ?? null,
    error_code: resp?.errorCode ?? null,
    alias_or_typo_hits: resp?.aliasOrTypoHits ?? [],
    warns: resp?.warns ?? [],
    code_chars: req?.codeChars ?? null,
    code_lines: req?.codeLines ?? null,
    req_bytes: cap.reqBytes,
    resp_bytes: cap.respBytes,
  }
  if (mode === 'verbose' && req?.codePreview) {
    rec.code_preview = req.codePreview
  }
  return rec
}

/**
 * 落盘器：一个 JSONL writer（目录延迟创建、按会话分文件、满 8 MiB 滚动）。
 *
 * 从 createTraceRecorder 里拆出来只为让那个函数守住 120 行的硬门；行为一字未变。
 * 写失败一律吞掉（fail-open：trace 不许打断 live 调用）。
 */
function makeTraceWriter(opts: TraceRecorderOptions, traceDir: string) {
  const nowFn = opts.now ?? (() => new Date())
  const maxFileBytes =
    Number.isFinite(opts.maxFileBytes) && Number(opts.maxFileBytes) > 0
      ? Math.floor(Number(opts.maxFileBytes))
      : TRACE_MAX_FILE_BYTES
  let dirReady = false
  // 每个文件的已写字节数；首次写时用 stat 补齐（Gateway 换代后继续追加旧文件时也按真实大小滚动）。
  const fileSizes = new Map<string, number>()

  const sizeOf = async (file: string): Promise<number> => {
    const known = fileSizes.get(file)
    if (known !== undefined) return known
    try {
      const st = await fs.stat(file)
      fileSizes.set(file, st.size)
      return st.size
    } catch {
      fileSizes.set(file, 0)
      return 0
    }
  }

  // 只保留当前 + 上一份：<name>.1.jsonl。旧的一份直接覆盖，避免滚动无限长。
  const rotate = async (file: string): Promise<void> => {
    const rotated = file.replace(/\.jsonl$/, '.1.jsonl')
    await fs.rm(rotated, { force: true })
    await fs.rename(file, rotated)
    fileSizes.set(file, 0)
  }

  return async function writeLine(entry: TraceRecord): Promise<void> {
    const date = (entry.ts || nowFn().toISOString()).slice(0, 10)
    const file = path.join(traceDir, `${date}_${sanitizeSessionId(entry.session)}.jsonl`)
    const line = JSON.stringify(entry) + '\n'
    if (opts.appendFile) {
      await opts.appendFile(file, line)
      return
    }
    if (!dirReady) {
      await fs.mkdir(traceDir, { recursive: true })
      dirReady = true
    }
    const bytes = Buffer.byteLength(line)
    let size = await sizeOf(file)
    if (size > 0 && size + bytes > maxFileBytes) {
      try {
        await rotate(file)
        size = 0
      } catch {
        /* fail-open: 滚动失败也继续写（上限约束让位于不打断 live 调用） */
      }
    }
    await fs.appendFile(file, line, 'utf8')
    fileSizes.set(file, size + bytes)
  }
}

export function createTraceRecorder(opts: TraceRecorderOptions): TraceRecorder | null {
  if (opts.mode === 'off') return null
  const traceDir = path.join(opts.workDir, 'trace')
  const writeLine = makeTraceWriter(opts, traceDir)
  let pending: Promise<void> = Promise.resolve()
  // 运行期模式（面板开关）：装配值只作为初值，之后可被 setMode 改写。
  let mode: TraceMode = opts.mode

  return {
    get mode(): TraceMode {
      return mode
    },
    traceDir,
    record(entry: TraceRecord): Promise<void> {
      // 已切到 off：不再落盘（在途的行照常写完，不丢已接受的数据）。
      if (mode === 'off') return pending
      pending = pending.then(() =>
        writeLine(entry).catch(() => {
          /* fail-open: trace write failures must never disrupt live calls */
        }),
      )
      return pending
    },
    flush(): Promise<void> {
      return pending
    },
    setMode(next: TraceMode): void {
      mode = next
    },
  }
}
