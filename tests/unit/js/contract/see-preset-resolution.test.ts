import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as plugin from '../../../../src/index'
import { SEE_OUTPUT_SCHEMA } from '../../../../src/tools/output-schema'
import { createFakeContext, type CapturedTool } from '../../../helpers/fake-context'
import { TINY_PNG, startFakeBackend } from '../../../helpers/fake-backend.mjs'

/** #17 PR3：preset=inspection 与无 roi 的通用分辨率告警（GUI + worker 两通道）。 */
let backend: Awaited<ReturnType<typeof startFakeBackend>>
let fake: ReturnType<typeof createFakeContext>
let tools: CapturedTool[]

function tool(name: string): CapturedTool {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error('missing tool ' + name)
  return t
}
async function run(name: string, args: unknown): Promise<any> {
  return await (tool(name).execute as any)(args, {})
}
function viewResponse(body: any, extra: Record<string, unknown> = {}) {
  const meta = {
    mode: body.mode || 'viewport',
    width: body.width || 1024,
    height: body.height || 576,
    ...extra,
  }
  return {
    status: 200,
    headers: {
      'content-type': 'image/png',
      'x-dsh-view': encodeURIComponent(JSON.stringify(meta)),
    },
    body: TINY_PNG,
  }
}
function ppmFromBody(body: any): number {
  const width = Number(body.width) || 1024
  if (body.ortho && body.ortho_scale) return width / (Number(body.ortho_scale) * 1000)
  const f = body.from as number[]
  const l = body.look_at as number[]
  const focus = Math.hypot(f[0] - l[0], f[1] - l[1], f[2] - l[2])
  if (!(focus > 0)) return 0
  return width / (focus * (36 / (Number(body.lens) || 50)) * 1000)
}
function jsonBody(payload: unknown) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(payload)),
  }
}
const SCENE_BBOX = {
  center: [0.5, 0.5, 0.5],
  span: 0.004,
  min: [0.498, 0.498, 0.498],
  max: [0.502, 0.502, 0.502],
  objects: 1,
}
const PRESET_OK = {
  name: 'inspection',
  scope: 'viewport',
  ok: true,
  applied: ['shading.light', 'shading.show_cavity', 'overlay.show_wireframes'],
  apply_errors: [],
  restore_errors: [],
  restored: { ok: true, checked: 9, mismatches: [] },
}

beforeAll(async () => {
  backend = await startFakeBackend()
  fake = createFakeContext()
  const attachments = {
    imageLimits: { mediaTypes: ['image/png'] },
    async saveImage({ data, name }: { data: Uint8Array; name: string }) {
      return {
        attachmentId: 'att-' + name,
        mediaType: 'image/png',
        bytes: data.length,
        width: 1,
        height: 1,
        name,
      }
    },
  }
  fake.ctx.get = ((name: string) => (name === 'attachments' ? attachments : undefined)) as any
  plugin.apply(fake.ctx, { autoStart: false, tui: false, port: backend.port })
  tools = fake.tools
})

afterAll(async () => {
  fake.dispose()
  await backend.close()
})

describe('blender_see generic resolution warning contract', () => {
  it('warns without roi from px_per_mm + scene_bbox and feeds the suggested roi back cleanly', async () => {
    backend.setHandler('POST /view', (body: any) =>
      viewResponse(body, {
        px_per_mm: body.from ? ppmFromBody(body) : 0.1,
        scene_bbox: SCENE_BBOX,
      }),
    )
    let warning: any
    try {
      const out = await run('blender_see', { viewpoint: 'viewport' })
      warning = out.resolution_warning
      expect(warning).toMatchObject({
        code: 'scene_below_resolution',
        threshold_px: 8,
        source: 'scene_bbox',
        px_per_mm: expect.any(Number),
        detail_mm: 4,
      })
      expect(warning.estimated_px).toBeLessThan(8)
      expect(warning.suggest.roi).toEqual({ center: [0.5, 0.5, 0.5], radius: 0.002 })
      expect(out.text).toContain('resolution_warning')
      expect(out.text).toContain(JSON.stringify(warning.suggest.roi))
      const schema = valueSchemaSpecToJsonSchema(SEE_OUTPUT_SCHEMA)
      expect(validateJsonSchemaValue(schema, out, 'value')).toEqual([])
    } finally {
      backend.setHandler('POST /view')
    }
    backend.setHandler('POST /view', (body: any) =>
      viewResponse(body, { px_per_mm: ppmFromBody(body), scene_bbox: SCENE_BBOX }),
    )
    try {
      const again = await run('blender_see', { roi: warning.suggest.roi })
      expect(again.resolution_warning).toBeUndefined()
      expect(again.text).not.toContain('resolution_warning')
    } finally {
      backend.setHandler('POST /view')
    }
  })

  it('stays silent when scene_bbox or px_per_mm is missing (never guesses)', async () => {
    backend.setHandler('POST /view', (body: any) => viewResponse(body, { px_per_mm: 0.1 }))
    try {
      const out = await run('blender_see', { viewpoint: 'viewport' })
      expect(out.resolution_warning).toBeUndefined()
      expect(out.text).not.toContain('resolution_warning')
    } finally {
      backend.setHandler('POST /view')
    }
  })
})

describe('blender_see inspection preset contract', () => {
  it('sends preset to /view and reports the restore check without warnings on success', async () => {
    let seen: any
    backend.setHandler('POST /view', (body: any) => {
      seen = body
      return viewResponse(body, { preset: PRESET_OK, verdict: 'pass' })
    })
    try {
      const out = await run('blender_see', {
        viewpoint: 'custom',
        from: '4,-4,3',
        look_at: '0,0,1',
        preset: 'inspection',
      })
      expect(seen.preset).toBe('inspection')
      expect(seen.mode).toBe('viewport')
      expect(out.preset).toMatchObject({ name: 'inspection', ok: true })
      expect(out.preset.restored.ok).toBe(true)
      expect(out.preset_warning).toBeUndefined()
      expect(out.text).toContain('preset=inspection')
      expect(out.text).not.toContain('preset_restore_failed')
      const schema = valueSchemaSpecToJsonSchema(SEE_OUTPUT_SCHEMA)
      expect(validateJsonSchemaValue(schema, out, 'value')).toEqual([])
    } finally {
      backend.setHandler('POST /view')
    }
  })

  it('degrades visibly when the backend reports a failed restore', async () => {
    const failed = {
      ...PRESET_OK,
      ok: false,
      restored: {
        ok: false,
        checked: 9,
        mismatches: [{ attr: 'shading.light', expected: 'MATERIAL', got: 'STUDIO' }],
      },
    }
    backend.setHandler('POST /view', (body: any) =>
      viewResponse(body, {
        preset: failed,
        verdict: 'degraded',
        preset_warning: {
          code: 'preset_restore_failed',
          why: '视口状态还原回读不一致：shading.light',
          hint: '检查用户视口状态后重试',
        },
      }),
    )
    try {
      const out = await run('blender_see', { preset: 'inspection' })
      expect(out.preset.ok).toBe(false)
      expect(out.preset.restored.ok).toBe(false)
      expect(out.preset_warning.code).toBe('preset_restore_failed')
      expect(out.text).toContain('degraded')
      expect(out.text).toContain('preset_restore_failed')
    } finally {
      backend.setHandler('POST /view')
    }
  })

  it('runs preset + generic warning on the worker channel and forwards structured fields', async () => {
    let spec: any
    backend.setHandler('POST /worker', (body: any) => {
      spec = body.spec
      return jsonBody({
        ok: true,
        op: 'see',
        result: {
          ok: true,
          png_b64: TINY_PNG.toString('base64'),
          ms: 4,
          width: 1024,
          height: 576,
          px_per_mm: 0.1,
          scene_bbox: SCENE_BBOX,
          preset: PRESET_OK,
          verdict: 'pass',
        },
      })
    })
    try {
      const out = await run('blender_see', { target: 'worker:w9', preset: 'inspection' })
      expect(spec.preset).toBe('inspection')
      expect(out.preset.ok).toBe(true)
      expect(out.resolution_warning).toMatchObject({
        code: 'scene_below_resolution',
        detail_mm: 4,
        source: 'scene_bbox',
      })
      expect(out.resolution_warning.suggest.roi).toEqual({
        center: [0.5, 0.5, 0.5],
        radius: 0.002,
      })
      expect(out.text).toContain('resolution_warning')
    } finally {
      backend.setHandler('POST /worker')
    }
  })

  it('surfaces a worker preset restore failure as degraded text + warning', async () => {
    const failed = { ...PRESET_OK, ok: false, restored: { ok: false, checked: 9, mismatches: [] } }
    backend.setHandler('POST /worker', () =>
      jsonBody({
        ok: true,
        op: 'see',
        result: {
          ok: true,
          png_b64: TINY_PNG.toString('base64'),
          ms: 4,
          width: 640,
          height: 360,
          preset: failed,
          verdict: 'degraded',
          warning: {
            code: 'preset_restore_failed',
            why: '视口状态还原回读不一致',
            hint: '检查场景后重试',
          },
        },
      }),
    )
    try {
      const out = await run('blender_see', { target: 'worker:w10', preset: 'inspection' })
      expect(out.preset.ok).toBe(false)
      expect(out.preset_warning.code).toBe('preset_restore_failed')
      expect(out.text).toContain('degraded')
      expect(out.text).toContain('preset_restore_failed')
    } finally {
      backend.setHandler('POST /worker')
    }
  })
})

describe('blender_see GUI camera missing contract (#17)', () => {
  it('maps a missing GUI scene camera to see_camera_missing instead of PANO/unsupported', async () => {
    backend.setHandler('POST /view', () => ({
      status: 502,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(
        JSON.stringify({
          ok: false,
          code: 'see_camera_missing',
          error:
            'view 失败: {"ok":false,"error":"see_camera_missing: 场景没有活动相机（scene.camera 为空）"}',
        }),
      ),
    }))
    try {
      const out = await run('blender_see', { viewpoint: 'camera' })
      expect(out.image).toBeUndefined()
      expect(out.envelope?.error?.code).toBe('see_camera_missing')
      expect(out.envelope?.error?.message).toContain('相机')
      expect(String(out.envelope?.error?.fix || '')).not.toContain('PANO')
      expect(out.text).not.toContain('PANO')
    } finally {
      backend.setHandler('POST /view')
    }
  })
})
