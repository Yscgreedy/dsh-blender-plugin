import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HeadlessRouteDeps } from './ports.js'
import { errorMessage, errorCode, errorField } from '../../foundation/json.js'
// HTTP 路由 /headless：同步无头
export function createHeadlessRoutes(E: HeadlessRouteDeps) {
  const { engine, json, writeGate, pushRtt, readBody, stats, streamJson } = E
  return {
    async headless(
      req: IncomingMessage,
      res: ServerResponse,
      _url: URL,
      _p: string,
    ): Promise<void> {
      const raw = await readBody(req)
      let payload: Record<string, unknown> = {}
      try {
        payload = JSON.parse(raw)
      } catch (e) {
        payload = {}
      }
      const gate = writeGate('/headless', payload)
      if (gate) {
        json(res, 409, gate)
        return
      }
      const t0 = Date.now()
      stats.headless++
      await streamJson(res, async () => {
        try {
          const out = await engine.headless(payload)
          stats.lastHeadlessMs = Date.now() - t0
          pushRtt('headless', stats.lastHeadlessMs)
          stats.lastError = null
          return { ok: !!out.ok, ms: out.ms, result: out }
        } catch (e) {
          stats.lastError = errorMessage(e)
          return {
            ok: false,
            ms: Date.now() - t0,
            error: stats.lastError,
            hint: errorField(e, 'hint') || null,
            code: errorCode(e) || null,
            // input_missing 的 tried / bases 是排障的关键证据，不能只留一句错误文本。
            evidence: errorField(e, 'evidence') || null,
          }
        }
      })
      return
    },
  }
}
