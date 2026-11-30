import type { IncomingMessage, ServerResponse } from 'node:http'
import { objArg } from './ports.js'
import type { PresetRouteDeps } from './ports.js'
import { errorMessage, errorField } from '../../foundation/json.js'
// HTTP 路由 /preset：配方库
export function createPresetRoutes(E: PresetRouteDeps) {
  const { engine, json, writeGate, readBody, stats, streamJson } = E
  return {
    async preset(req: IncomingMessage, res: ServerResponse, _url: URL, _p: string): Promise<void> {
      // 配方库：save / list / get / delete / apply / export / import / help
      const raw = await readBody(req)
      let payload: Record<string, unknown> = {}
      try {
        payload = JSON.parse(raw)
      } catch (e) {
        payload = {}
      }
      const op = String(payload.op || 'list')
      const gate = writeGate('/preset', payload)
      if (gate) {
        json(res, 409, gate)
        return
      }
      stats.preset = (stats.preset || 0) + 1
      await streamJson(res, async () => {
        try {
          const r = objArg(await engine.preset(op, payload.args || {}))
          return { ok: !!(r && r.ok !== false), op: op, result: r }
        } catch (e) {
          stats.lastError = errorMessage(e)
          return {
            ok: false,
            op: op,
            error: stats.lastError,
            diagnosis: errorField(e, 'diagnosis') || null,
          }
        }
      })
      return
    },
  }
}
