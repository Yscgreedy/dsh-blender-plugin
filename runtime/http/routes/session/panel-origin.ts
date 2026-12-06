// 面板的来源门：会话面板（浏览器）与终端 / agent 共用 /lease 这一条通道，
// 只有回环来源（或没有 Origin 的终端 / agent 调用）能读到数据、做得了决定。

export interface SessionApiResult {
  status: number
  body: Record<string, unknown>
  /**
   * True when the response answers a browser (the session panel): the lease
   * route then adds the host CORS headers so the page can read it.
   */
  cors?: boolean
}

/**
 * Loopback origins the session panel may be served from. A browser page on any
 * other origin gets no data and no decision: the panel's handle is not a public
 * capability. Requests without an Origin (the human's curl, an agent call) are
 * not browsers and keep the pre-panel behaviour.
 */
const PANEL_ORIGIN_RE = /^(https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?|dsh-app:\/\/app)$/

export function panelOriginAllowed(origin: unknown): boolean {
  const raw = String(origin || '').trim()
  if (!raw) return true
  return PANEL_ORIGIN_RE.test(raw)
}

/** One refusal shape for every panel action reached from a foreign origin. */
export function forbiddenOrigin(what: string, origin?: unknown): SessionApiResult {
  return {
    status: 403,
    cors: true,
    body: {
      ok: false,
      code: 'origin_not_allowed',
      root_cause: what + ' from this origin is not accepted',
      fix: 'use the session panel of the DSH conversation (loopback origin), or the terminal command from the receipt',
      evidence: { origin: origin === undefined ? null : String(origin || '') },
    },
  }
}
