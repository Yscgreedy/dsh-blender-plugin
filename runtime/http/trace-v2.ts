// Schema v2 Trace 记录构建器、四档内容契约、脱敏、外置 Blob 拆分与事件构造（#80）。

import crypto from 'node:crypto'
import type { TraceLevel } from '../core/sessions/trace-policy.js'
import { isRecord } from '../foundation/json.js'
import { buildTraceRecord, redactText } from './trace.js'
import type { TraceCapture } from './trace.js'

export const TRACE_BLOB_THRESHOLD_BYTES = 4096

export interface TraceBlobInput {
  field: 'req_payload' | 'resp_payload'
  content: string
  ext: 'json' | 'py' | 'txt'
}

export interface BuiltV2Trace {
  record: Record<string, unknown>
  blobs: TraceBlobInput[]
}

const SECRET_KEEP_WS: readonly RegExp[] = [
  /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
]

const SECRET_KV_KEEP_WS =
  /((?:api[_-]?key|token|secret|password)['"]?\s*[:=]\s*['"]?)[^\s'",;}{]+/gi

function redactKeepNewlines(input: string): string {
  let out = String(input)
  for (const re of SECRET_KEEP_WS) out = out.replace(re, '[REDACTED]')
  return out.replace(SECRET_KV_KEEP_WS, '$1[REDACTED]')
}

function sha256Hex(text: string, len = 16): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, len)
}

function sanitizeValue(val: unknown, depth = 0): unknown {
  if (depth > 3) return '[...]'
  if (typeof val === 'string') return redactText(val, 160)
  if (typeof val === 'number' || typeof val === 'boolean' || val === null) return val
  if (Array.isArray(val)) return val.slice(0, 12).map((item) => sanitizeValue(item, depth + 1))
  if (isRecord(val)) {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(val)) {
      if (k === 'code' || k === 'script') continue
      if (count >= 16) break
      if (/^(?:api[_-]?key|token|secret|password)$/i.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = sanitizeValue(v, depth + 1)
      }
      count += 1
    }
    return out
  }
  return String(val)
}

function extractParamsSummary(rawBody: string | undefined): Record<string, unknown> | null {
  if (!rawBody) return null
  try {
    const parsed: unknown = JSON.parse(rawBody)
    if (!isRecord(parsed)) return null
    const summary = sanitizeValue(parsed)
    if (!isRecord(summary)) return null
    const text = JSON.stringify(summary)
    if (text.length <= 800) return summary
    return { _truncated: true, preview: text.slice(0, 800) + '...' }
  } catch {
    return null
  }
}

function extractRawCode(rawBody: string | undefined): string | null {
  if (!rawBody) return null
  try {
    const parsed: unknown = JSON.parse(rawBody)
    if (!isRecord(parsed)) return null
    if (typeof parsed.code === 'string') return parsed.code
    if (typeof parsed.script === 'string') return parsed.script
    if (parsed.recipe !== undefined && parsed.recipe !== null) {
      return typeof parsed.recipe === 'string' ? parsed.recipe : JSON.stringify(parsed.recipe)
    }
    return null
  } catch {
    return null
  }
}

function extractErrorDetail(
  obj: unknown,
  ok: boolean,
  verdict: string | null,
): Record<string, unknown> | null {
  if (!isRecord(obj)) return null
  const inner = isRecord(obj.result) ? obj.result : null
  const hasErr = !ok || verdict === 'fail' || verdict === 'degraded' || obj.error_code || obj.error
  if (!hasErr) return null
  const out: Record<string, unknown> = {}
  for (const key of ['root_cause', 'fix', 'error', 'detail', 'message']) {
    const val = obj[key] ?? inner?.[key]
    if (typeof val === 'string' && val.trim()) out[key] = redactText(val, 300)
  }
  if (isRecord(obj.evidence)) out.evidence = sanitizeValue(obj.evidence)
  else if (isRecord(inner?.evidence)) out.evidence = sanitizeValue(inner.evidence)
  return Object.keys(out).length ? out : null
}

function extractResultSummary(obj: unknown): Record<string, unknown> | null {
  if (!isRecord(obj)) return null
  const inner = isRecord(obj.result) ? obj.result : null
  const out: Record<string, unknown> = {}
  for (const key of ['ok', 'verdict', 'status', 'code', 'job_id', 'id', 'session_id', 'changed']) {
    const val = obj[key] !== undefined ? obj[key] : inner?.[key]
    if (val !== undefined) out[key] = sanitizeValue(val)
  }
  return Object.keys(out).length ? out : null
}

function appendFullPayloads(
  cap: TraceCapture,
  record: Record<string, unknown>,
  blobs: TraceBlobInput[],
): void {
  if (cap.rawReqBody !== undefined) {
    const reqText = redactKeepNewlines(cap.rawReqBody)
    if (Buffer.byteLength(reqText, 'utf8') > TRACE_BLOB_THRESHOLD_BYTES) {
      blobs.push({ field: 'req_payload', content: reqText, ext: 'json' })
    } else {
      record.req_payload = reqText
    }
  }
  if (cap.rawRespObj !== undefined) {
    let respText: string
    try {
      respText = redactKeepNewlines(JSON.stringify(cap.rawRespObj) || '')
    } catch {
      respText = redactKeepNewlines(String(cap.rawRespObj))
    }
    if (Buffer.byteLength(respText, 'utf8') > TRACE_BLOB_THRESHOLD_BYTES) {
      blobs.push({ field: 'resp_payload', content: respText, ext: 'json' })
    } else {
      record.resp_payload = respText
    }
  }
}

export function buildV2TraceRecord(
  cap: TraceCapture,
  level: TraceLevel,
  now: Date = new Date(),
): BuiltV2Trace {
  const baseMode = level === 'metrics' ? '1' : 'verbose'
  const base = buildTraceRecord(cap, baseMode, now)
  const caller = cap.caller
  // #88: 等待与执行是 ms 的二分，不是两个独立累加器。旧口径只有 py 锁会写 wait_ms、
  // 只有 addon send 会写 exec_ms，于是 blender_session 的 30s addon 握手既不算等待也
  // 不算执行，两个字段一起恒为 0。现在 wait_ms 只记已归因的阻塞等待（并夹在 ms 内），
  // 执行段一律取差 —— 任何调用都满足 wait_ms + exec_ms === ms。
  const waitMs = Math.min(base.ms, Math.max(0, Math.round(cap.waitMs ?? 0)))
  const record: Record<string, unknown> = {
    schema: 2,
    kind: 'call',
    ...base,
    agent: caller?.agentId ?? 'anonymous',
    method: cap.method,
    wait_ms: waitMs,
    exec_ms: base.ms - waitMs,
  }
  if (cap.imageMeta) record.image = cap.imageMeta
  const blobs: TraceBlobInput[] = []
  if (level === 'diagnostic' || level === 'full') {
    const params = extractParamsSummary(cap.rawReqBody)
    if (params) record.params_summary = params
    const rawCode = extractRawCode(cap.rawReqBody)
    if (rawCode !== null) {
      record.code_preview = redactText(rawCode, 500)
      record.code_sha256 = sha256Hex(rawCode, 16)
    }
    const errDetail = extractErrorDetail(cap.rawRespObj, base.ok, base.verdict)
    if (errDetail) record.error_detail = errDetail
    const resSummary = extractResultSummary(cap.rawRespObj)
    if (resSummary) record.result_summary = resSummary
  }
  if (level === 'full') {
    appendFullPayloads(cap, record, blobs)
  }
  return { record, blobs }
}

export function shouldKeepRecord(rec: Record<string, unknown>, errorsOnly: boolean): boolean {
  if (!errorsOnly) return true
  if (rec.ok === false) return true
  if (rec.verdict === 'fail' || rec.verdict === 'degraded') return true
  if (typeof rec.error_code === 'string' && rec.error_code) return true
  if (Array.isArray(rec.warns) && rec.warns.length > 0) return true
  return false
}

export function isNoisyJobPoll(cap: TraceCapture, rec: Record<string, unknown>): boolean {
  if (cap.method !== 'GET' || cap.route !== '/job') return false
  if (rec.ok === false || rec.error_code) return false
  if (rec.verdict === 'fail' || rec.verdict === 'degraded') return false
  if (Array.isArray(rec.warns) && rec.warns.length > 0) return false
  return true
}

export function buildJobTransitionEvent(input: {
  rootSessionId: string
  workspace: string | null
  jobId: string
  kind: string
  from: string | null
  to: string
  reason: string
  at: number
}): Record<string, unknown> {
  return {
    schema: 2,
    ts: new Date(input.at).toISOString(),
    kind: 'job_transition',
    root_session: input.rootSessionId,
    workspace: input.workspace,
    job_id: input.jobId,
    job_kind: input.kind,
    from: input.from,
    to: input.to,
    reason: input.reason,
    ok: input.to !== 'failed',
  }
}

/**
 * 会话/子代理生命周期事件（#88）。
 *
 * 与 `buildAddonEvent` 同一口径（`kind=event` + `event` 名字），但没有 addon 实例：
 * 它回答的是“这个 trace 会话目录是什么时候、由谁建起来的”，所以 `session_open`
 * 在会话第一次出现在 Gateway 时就落盘，不依赖有没有后台作业。
 */
export function buildLifecycleEvent(input: {
  rootSessionId: string
  workspace: string | null
  event: string
  detail: Record<string, unknown>
  at?: number
}): Record<string, unknown> {
  return {
    schema: 2,
    ts: new Date(input.at ?? Date.now()).toISOString(),
    kind: 'event',
    root_session: input.rootSessionId,
    workspace: input.workspace,
    event: input.event,
    detail: input.detail,
    ok: true,
  }
}

export function buildAddonEvent(input: {
  rootSessionId: string
  workspace: string | null
  instanceId: string
  eventName: string
  detail: Record<string, unknown>
  at?: number
}): Record<string, unknown> {
  return {
    schema: 2,
    ts: new Date(input.at ?? Date.now()).toISOString(),
    kind: 'event',
    root_session: input.rootSessionId,
    workspace: input.workspace,
    instance_id: input.instanceId,
    event: input.eventName,
    detail: input.detail,
    ok: input.eventName !== 'connection_closed',
  }
}
