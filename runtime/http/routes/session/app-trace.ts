import { timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { defaultTraceConfigFile, defaultTraceDir } from '../../../core/sessions/trace-policy.js'
import type { IncomingMessage } from 'node:http'
import { currentCaller } from '../../caller.js'
import type { SessionControl } from './api.js'

const key = Buffer.from(process.env.DSH_BLENDER_MCP_APP_TRACE_KEY || '')
delete process.env.DSH_BLENDER_MCP_APP_TRACE_KEY

export function traceStorage(port: number): { file: string; fallbackDir: string } {
  const file = defaultTraceConfigFile()
  const fallbackDir = defaultTraceDir()
  if (key.length !== 64) return { file, fallbackDir }
  return {
    file: path.join(path.dirname(file), 'dsh-blender.trace.antigravity-' + port + '.json'),
    fallbackDir: path.join(fallbackDir, 'antigravity-' + port),
  }
}

const STATUS = 'mcp_app_trace_status'
const SET = 'mcp_app_trace_set'

export function appTraceConfig(
  req: IncomingMessage,
  payload: Record<string, unknown>,
  trace: SessionControl['trace'],
): { status: number; body: { ok: boolean; code?: string } } | null {
  if (payload.action !== STATUS && payload.action !== SET) return null
  const method = payload.action === SET ? 'POST' : 'GET'
  const caller = currentCaller()
  const supplied = req.headers['x-dsh-app-trace-key']
  if (
    req.method !== method ||
    req.headers.origin !== undefined ||
    caller?.role !== 'main' ||
    caller.agentId !== 'antigravity' ||
    !caller.hostId.startsWith('antigravity-pid-') ||
    typeof supplied !== 'string' ||
    key.length !== 64 ||
    Buffer.byteLength(supplied) !== key.length ||
    !timingSafeEqual(Buffer.from(supplied), key)
  ) {
    return { status: 403, body: { ok: false, code: 'app_trace_not_authorized' } }
  }
  if (!trace) return { status: 503, body: { ok: false, code: 'trace_not_wired' } }
  if (payload.action === STATUS) return { status: 200, body: { ok: true } }

  const { scope, level, errorsOnly } = payload
  const scoped = scope === 'workspace' || scope === 'session'
  const target = scope === 'workspace' ? caller.workspace : caller.dshSessionId
  if (
    (!scoped && scope !== 'global') ||
    (scoped && !target) ||
    (level === undefined && errorsOnly === undefined) ||
    (level !== undefined &&
      (typeof level !== 'string' ||
        (!['off', 'metrics', 'diagnostic', 'full'].includes(level) &&
          !(scoped && level === 'inherit')))) ||
    (errorsOnly !== undefined &&
      typeof errorsOnly !== 'boolean' &&
      !(scoped && errorsOnly === null)) ||
    Object.keys(payload).some((name) => !['action', 'scope', 'level', 'errorsOnly'].includes(name))
  ) {
    return { status: 400, body: { ok: false, code: 'invalid_trace_edit' } }
  }

  const result = trace.set({
    scope,
    level,
    errorsOnly,
    ...(scoped ? { target } : {}),
    dshSessionId: caller.dshSessionId,
    workspace: caller.workspace,
  })
  return result.ok === true
    ? { status: 200, body: { ok: true } }
    : { status: 409, body: { ok: false, code: 'trace_write_failed' } }
}
