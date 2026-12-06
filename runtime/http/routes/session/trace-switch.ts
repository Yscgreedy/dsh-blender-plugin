// 面板的 trace（调用统计）开关：读状态（GET /lease?action=trace_panel）
// 与换模式（POST /lease {action:trace_set, mode}）。
//
// 与 consent 策略同一条门：只答回环来源，且不认 DSH 身份头 —— 模型不能自己把
// 调用统计打开/关掉，那是人的观测决定。写入只碰配置文件里的 `trace` 一个键。
import { tracePanelPayload, traceSettingView } from '../../../core/sessions/trace-policy.js'
import { forbiddenOrigin, panelOriginAllowed } from './panel-origin.js'
import type { SessionApiResult } from './panel-origin.js'
import type { SessionControl } from './api.js'

export function traceAction(
  action: string,
  payload: Record<string, unknown>,
  origin: unknown,
  control?: SessionControl,
): SessionApiResult | null {
  if (action !== 'trace_panel' && action !== 'trace_set') return null
  if (!panelOriginAllowed(origin)) return forbiddenOrigin('the trace switch', origin)
  const wired = control && control.trace ? control.trace : null
  if (action === 'trace_panel') {
    const view = wired ? wired.view() : tracePanelPayload(traceSettingView(), false)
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
  const out = wired.set(payload.mode)
  // 「改完什么时候生效」是面板必须回答的一件事：控制器没写就按立即生效答，
  // 免得面板上出现「改完了但不知道要不要重启」的空白。失败时补齐 code / root_cause。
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
