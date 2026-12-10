// 面板的 trace（调用统计）开关：读状态（GET /lease?action=trace_panel）
// 与三层作用域写配置（POST /lease {action:trace_set, scope, target?, level?, dir?, errorsOnly?}）。
//
// 与 consent 策略同一条门：只答回环来源，且不认 DSH 身份头 —— 模型不能自己把
// 调用统计打开/关掉，那是人的观测决定。
import {
  defaultTraceConfigFile,
  readTraceConfig,
  tracePanelPayload,
} from '../../../core/sessions/trace-policy.js'
import type { TraceResolveContext } from '../../../core/sessions/trace-policy.js'
import { forbiddenOrigin, panelOriginAllowed } from './panel-origin.js'
import type { SessionApiResult } from './panel-origin.js'
import type { SessionControl } from './api.js'

function extractTraceContext(payload: Record<string, unknown>): TraceResolveContext {
  const rootSessionId =
    String(payload.dshSessionId || payload.sessionId || payload.session_id || '').trim() || null
  const workspace =
    typeof payload.workspace === 'string' && payload.workspace.trim()
      ? payload.workspace.trim()
      : null
  return { rootSessionId, workspace }
}

function normalizeTraceSetPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.scope !== undefined) return payload
  // 过渡期兼容旧面板：{ action: 'trace_set', mode } → global scope
  if (payload.mode !== undefined) {
    return { ...payload, scope: 'global', level: payload.mode }
  }
  return payload
}

export function traceAction(
  action: string,
  payload: Record<string, unknown>,
  origin: unknown,
  control?: SessionControl,
): SessionApiResult | null {
  if (action !== 'trace_panel' && action !== 'trace_set') return null
  if (!panelOriginAllowed(origin)) return forbiddenOrigin('the trace switch', origin)
  const wired = control && control.trace ? control.trace : null
  const ctx = extractTraceContext(payload)
  if (action === 'trace_panel') {
    const view = wired
      ? wired.view(ctx)
      : tracePanelPayload(readTraceConfig(), ctx, false, defaultTraceConfigFile())
    return { status: 200, cors: true, body: { ok: true, trace: view, wired: !!wired } }
  }
  if (!wired)
    return {
      status: 503,
      cors: true,
      body: {
        ok: false,
        code: 'trace_not_wired',
        root_cause: 'this Gateway was assembled without a trace controller',
        fix: 'restart the Gateway (the plugin spawns it), then switch again in the panel',
      },
    }
  const out = wired.set(normalizeTraceSetPayload(payload))
  const effective =
    out.effective === undefined ? (out.ok === true ? 'immediate' : null) : out.effective
  const body =
    out.ok === true
      ? { ...out, effective }
      : {
          ...out,
          effective,
          code: out.code || 'trace_write_failed',
          root_cause: String(out.root_cause || out.error || 'trace switch failed'),
        }
  return { status: out.ok === true ? 200 : 409, cors: true, body }
}
