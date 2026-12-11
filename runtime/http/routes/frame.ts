import type { IncomingMessage, ServerResponse } from 'node:http'
import { objArg } from './ports.js'
import type { FrameRouteDeps } from './ports.js'
import { errorMessage, errorField } from '../../foundation/json.js'
import { recordTraceBinaryResponse } from '../trace.js'
// HTTP 路由 /frame：单帧 PNG
export function createFrameRoutes(E: FrameRouteDeps) {
  const { engine, json, pushRtt, stats } = E
  return {
    async frame(req: IncomingMessage, res: ServerResponse, url: URL, _p: string): Promise<void> {
      const size = Math.max(120, Math.min(1600, Number(url.searchParams.get('size') || 560)))
      const full = url.searchParams.get('full') === '1'
      // area=-1 captures the whole window; area>=0 captures that area (反馈 6 full=true).
      const areaIndex = Number(url.searchParams.get('area') ?? (full ? '-1' : '0'))
      const t0 = Date.now()
      try {
        const out = objArg(full ? await engine.frameArea(areaIndex) : await engine.frame(size))
        stats.frames++
        stats.lastFrameMs = Date.now() - t0
        pushRtt('frame', stats.lastFrameMs)
        stats.lastError = null
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
        const png = out.png
        const pngBuf = typeof png === 'string' || Buffer.isBuffer(png) ? png : undefined
        recordTraceBinaryResponse({ bytes: pngBuf ? Buffer.byteLength(pngBuf) : 0 })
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
