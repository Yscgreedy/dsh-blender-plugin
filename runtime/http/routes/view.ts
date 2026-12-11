import type { IncomingMessage, ServerResponse } from 'node:http'
import { objArg } from './ports.js'
import type { ViewRouteDeps } from './ports.js'
import { errorMessage, errorField } from '../../foundation/json.js'
import { CFG } from '../../config.js'
import { imageBudgetPayload } from '../../config-image.js'
import { recordTraceBinaryResponse } from '../trace.js'
function recordViewTrace(meta: Record<string, unknown>, pngBuf: string | Buffer | undefined): void {
  recordTraceBinaryResponse({
    bytes: pngBuf ? Buffer.byteLength(pngBuf) : 0,
    width: typeof meta.width === 'number' ? meta.width : null,
    height: typeof meta.height === 'number' ? meta.height : null,
    viewpoint: typeof meta.mode === 'string' ? meta.mode : null,
    warning: typeof meta.warning === 'string' ? meta.warning : null,
  })
}

// HTTP 路由 /view：自定义视角
export function createViewRoutes(E: ViewRouteDeps) {
  const { engine, json, pushRtt, readBody, stats } = E
  return {
    async view(req: IncomingMessage, res: ServerResponse, _url: URL, _p: string): Promise<void> {
      const raw = await readBody(req)
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(raw)
      } catch (e) {
        payload = {}
      }
      const t0 = Date.now()
      try {
        const out = objArg(await engine.view(objArg(payload)))
        const meta = objArg(out.meta)
        stats.views++
        stats.lastViewMs = Date.now() - t0
        pushRtt('view', stats.lastViewMs)
        stats.lastError = null
        if (payload.asJson) {
          json(res, 200, { ok: true, ms: Date.now() - t0, meta: out.meta })
          return
        }
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'no-store',
          // ⚠ 实测坑（v0.9.1）：HTTP 头值不能含非 ASCII —— warning 里有中文，直接塞会 502 "Invalid character in header content"。
          // 所以整段 URL 编码后再放头里（客户端 decodeURIComponent 还原）。
          'x-dsh-view': encodeURIComponent(
            JSON.stringify({
              mode: meta.mode,
              ms: meta.ms,
              path: meta.path,
              width: meta.width,
              height: meta.height,
              coverage_estimate: meta.coverage_estimate,
              objects_in_frame: meta.objects_in_frame,
              min_margin_px: meta.min_margin_px,
              scene_bbox: meta.scene_bbox,
              warning: meta.warning,
              // v3.3.2（#14）：fallback_from 只在 meta 里一份；verdict 与机位反解状态一并露出。
              fallback_from: objArg(meta.meta).fallback_from ?? null,
              verdict: meta.verdict ?? null,
              framing_inverse: objArg(meta.meta).framing_inverse ?? null,
              view_matrix: objArg(meta.matrix).view || null,
              camera: meta.camera ?? null,
              frame: meta.frame ?? null,
              preview_only: meta.preview_only === true,
              dof_ignored: meta.dof_ignored === true,
              motion_blur_ignored: meta.motion_blur_ignored === true,
              pixel_aspect: meta.pixel_aspect ?? null,
              // 宿主按它算"这张图会不会被供应商二次缩放"（预算权威在 runtime/config-image.ts）。
              budget: imageBudgetPayload(CFG.image),
              shading_used: objArg(meta.meta).shading_used || null,
              region: objArg(meta.meta).region || null,
            }).slice(0, 6000),
          ),
        })
        const png = out.png
        const pngBuf = typeof png === 'string' || Buffer.isBuffer(png) ? png : undefined
        recordViewTrace(meta, pngBuf)
        res.end(pngBuf)
      } catch (e) {
        stats.lastError = errorMessage(e)
        json(res, 502, {
          ok: false,
          error: stats.lastError,
          diagnosis: errorField(e, 'diagnosis') || null,
        })
      }
      return
    },
  }
}
