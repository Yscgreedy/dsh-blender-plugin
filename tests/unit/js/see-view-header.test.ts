import { describe, expect, it } from 'vitest'
import { createViewRoutes } from '../../../runtime/http/routes/view'

/** #17 真机回归：x-dsh-view header 必须带 px_per_mm / visible_threshold_mm / focus_distance / clip_start，
 * 否则客户端只能拿到像素，resolution_warning 永远触发不了。 */
describe('runtime /view x-dsh-view header (#17)', () => {
  it('forwards calibration, preset report and clip_start in the header', async () => {
    const meta = {
      mode: 'viewport',
      ms: 12,
      path: '/tmp/a.png',
      width: 1024,
      height: 576,
      px_per_mm: 1.3686,
      visible_threshold_mm: 3.288,
      focus_distance: 1.03928,
      clip_start: 0.000989,
      frame_metrics: {
        px_per_mm: 1.3686,
        focus_distance: 1.03928,
        visible_threshold_mm: 3.288,
        clip_start: 0.000989,
      },
      scene_bbox: { center: [0, 0, 0.5], span: 0.4, objects: 1 },
      verdict: 'pass',
      preset: { name: 'inspection', ok: true, restored: { ok: true, checked: 12, mismatches: [] } },
      meta: { shading_used: 'SOLID', region: [0, 0, 1024, 576] },
      matrix: { view: [[1, 0, 0, 0]] },
    }
    const headers: Record<string, string> = {}
    let body: Buffer | undefined
    const res = {
      writeHead(_status: number, h: Record<string, string>) {
        Object.assign(headers, h)
        return res
      },
      end(b?: Buffer) {
        body = b
        return res
      },
    }
    const routes = createViewRoutes({
      engine: { view: async () => ({ png: Buffer.from('PNG'), meta }) },
      readBody: async () => JSON.stringify({ mode: 'viewport' }),
      stats: { views: 0, lastViewMs: 0, lastError: null } as any,
      pushRtt: () => {},
      json: () => {},
    })
    await routes.view({} as any, res as any, new URL('http://127.0.0.1/view'), '/view')
    const header = JSON.parse(decodeURIComponent(headers['x-dsh-view']))
    expect(header).toMatchObject({
      px_per_mm: 1.3686,
      visible_threshold_mm: 3.288,
      focus_distance: 1.03928,
      clip_start: 0.000989,
      scene_bbox: { center: [0, 0, 0.5], span: 0.4, objects: 1 },
      preset: { name: 'inspection', ok: true },
    })
    expect(header.frame_metrics.px_per_mm).toBe(1.3686)
    expect(body?.toString()).toBe('PNG')
  })
})
