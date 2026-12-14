import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as plugin from '../../../../src/index'
import { SEE_OUTPUT_SCHEMA } from '../../../../src/tools/output-schema'
import { createFakeContext, type CapturedTool } from '../../../helpers/fake-context'
import { TINY_PNG, startFakeBackend } from '../../../helpers/fake-backend.mjs'

/**
 * roi 局部特写取景 + 分辨率不足告警的通道契约（issue #17 PR2）。
 *
 * 三条现场口径：
 *  1. roi 必须真的换成 /view 的 from/look_at（或 ortho_scale），不能"收下参数、出广角图"；
 *  2. 后端回的是降级/广角帧时，回执要给结构化 resolution_warning 与**可直接喂回**的 roi；
 *  3. 喂回去的那一版真的够 8 px —— 所以第二次的标定按请求机位现算，而不是再演一遍降级。
 */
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

function requestsSince(mark: number): any[] {
  return backend.requests.slice(mark)
}

function viewSince(mark: number): any | undefined {
  return requestsSince(mark).find((r: any) => r.method === 'POST' && r.path === '/view')
}

/** /view 响应：meta 走 x-dsh-view 头（与真后端同一编码），PNG 用 1×1 占位。 */
function viewResponse(body: any, extra: Record<string, unknown> = {}) {
  const meta = {
    mode: body.mode || 'viewport',
    width: body.width || 560,
    height: body.height || 315,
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

/** 后端 _frame_metrics 同口径：像素/毫米（1 BU = 1 m，sensor 36 mm）。 */
function ppmFromBody(body: any): number {
  const width = Number(body.width) || 1024
  if (body.ortho && body.ortho_scale) return width / (Number(body.ortho_scale) * 1000)
  const from = body.from as number[]
  const look = body.look_at as number[]
  const focus = Math.hypot(from[0] - look[0], from[1] - look[1], from[2] - look[2])
  if (!(focus > 0)) return 0
  return width / (focus * (36 / (Number(body.lens) || 50)) * 1000)
}

/** 一张 3 mm 薄板的 bbox：正常出图时它不该告警，降级成广角帧时必须告警。 */
const THIN_ROI = {
  bbox: [
    [0, 0, 0],
    [0.05, 0.003, 0.02],
  ],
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

describe('blender_see roi contract', () => {
  it('converts a bbox roi into a /view from/look_at + lens (no wide fallback shot)', async () => {
    const mark = backend.requests.length
    const out = await run('blender_see', {
      roi: {
        bbox: [
          [0, 0, 0],
          [1, 1, 1],
        ],
      },
    })
    expect(out.image).toBeTruthy()
    const body = viewSince(mark)?.body
    expect(body).toMatchObject({
      mode: 'viewport',
      width: 1024,
      height: 576,
      lens: 50,
      ortho: false,
    })
    expect(body.look_at).toEqual([0.5, 0.5, 0.5])
    expect(Array.isArray(body.from)).toBe(true)
    expect(body.from).toHaveLength(3)
    // from 与 look_at 之间真的有距离（不是把相机放在物体中心）
    expect(Math.hypot(body.from[0] - 0.5, body.from[1] - 0.5, body.from[2] - 0.5)).toBeGreaterThan(
      0.5,
    )
    expect(out.text).toContain('SEE custom')
  })

  it('converts a center+radius roi with ortho into ortho_scale (no lens)', async () => {
    const mark = backend.requests.length
    await run('blender_see', {
      viewpoint: 'custom',
      roi: { center: [0, 0, 1], radius: 0.2 },
      ortho: true,
    })
    const body = viewSince(mark)?.body
    expect(body).toMatchObject({ mode: 'viewport', ortho: true, look_at: [0, 0, 1] })
    expect(typeof body.ortho_scale).toBe('number')
    expect(body.ortho_scale).toBeGreaterThan(0)
    // 正交档不靠 lens：不该把 50 也塞过去
    expect(body.lens).toBeUndefined()
  })

  it('honored framing: a close-up that really resolves the detail raises no warning', async () => {
    backend.setHandler('POST /view', (body: any) =>
      viewResponse(body, { px_per_mm: ppmFromBody(body) }),
    )
    try {
      const out = await run('blender_see', { roi: THIN_ROI })
      expect(out.image).toBeTruthy()
      expect(out.resolution_warning).toBeUndefined()
      expect(out.text).not.toContain('resolution_warning')
      expect(out.budget?.fits).toBe(true)
    } finally {
      backend.setHandler('POST /view')
    }
  })

  it('degraded/wide frame: emits a structured warning whose suggest.roi is directly reusable', async () => {
    // 后端只回了一张广角帧（0.5 px/mm）：3 mm 的细节 = 1.5 px，这一帧读不出来
    backend.setHandler('POST /view', (body: any) => viewResponse(body, { px_per_mm: 0.5 }))
    let warning: any
    try {
      const out = await run('blender_see', { roi: THIN_ROI })
      warning = out.resolution_warning
      expect(warning).toBeTruthy()
      expect(warning).toMatchObject({
        code: 'roi_below_resolution',
        threshold_px: 8,
        estimated_px: 1.5,
        detail_mm: 3,
        px_per_mm: 0.5,
      })
      expect(warning.suggest.roi).toEqual({ center: [0.025, 0.0015, 0.01], radius: 0.0015 })
      expect(warning.suggest.estimated_px).toBe(Math.round(1024 / 1.15))
      // 文本面也要说清楚，否则模型会当成"自己看不清"去加大 max_size
      expect(out.text).toContain('resolution_warning')
      expect(out.text).toContain(JSON.stringify(warning.suggest.roi))
      // 结构化字段必须过 output.schema（envelope/顶部都算）……
      const schema = valueSchemaSpecToJsonSchema(SEE_OUTPUT_SCHEMA)
      expect(validateJsonSchemaValue(schema, out, 'value')).toEqual([])
      // ……而且 schema 必须显式声明这两个键：additionalProperties=true 会让"漏声明"照样通过校验，
      // 所以这里直接读 schema 的 properties，防止字段被悄悄删掉。
      const props = Object.keys(
        (schema as { properties?: Record<string, unknown> }).properties ?? {},
      )
      expect(props).toEqual(expect.arrayContaining(['budget', 'resolution_warning']))
    } finally {
      backend.setHandler('POST /view')
    }

    // 把建议原样喂回去：这一版真的够 8 px（标定按请求机位现算）
    backend.setHandler('POST /view', (body: any) =>
      viewResponse(body, { px_per_mm: ppmFromBody(body) }),
    )
    try {
      const mark = backend.requests.length
      const again = await run('blender_see', { roi: warning.suggest.roi })
      expect(again.image).toBeTruthy()
      expect(again.resolution_warning).toBeUndefined()
      const body = viewSince(mark)?.body
      expect(body.from).toBeTruthy()
      expect(body.look_at).toBeTruthy()
      expect(warning.suggest.estimated_px).toBeGreaterThanOrEqual(8)
    } finally {
      backend.setHandler('POST /view')
    }
  })

  it('stays silent when the backend reports no calibration (never invent a number)', async () => {
    const out = await run('blender_see', { roi: THIN_ROI })
    expect(out.resolution_warning).toBeUndefined()
    expect(out.text).not.toContain('resolution_warning')
  })

  it('rejects roi together with explicit from/look_at or fit without calling /view', async () => {
    const roi = { center: [0, 0, 1], radius: 0.2 }
    for (const args of [
      { viewpoint: 'custom', roi, from: '4,-4,3', look_at: '0,0,1' },
      { viewpoint: 'custom', roi, look_at: '0,0,1' },
      { viewpoint: 'custom', roi, fit: 'object' },
    ]) {
      const mark = backend.requests.length
      const out = await run('blender_see', args)
      expect(out.envelope?.error?.code).toBe('invalid_params')
      expect(out.text).toContain('roi')
      expect(requestsSince(mark).some((r: any) => r.path === '/view')).toBe(false)
    }
  })

  it('keeps viewport / camera / sequence semantics: roi there is a structured rejection', async () => {
    const roi = { center: [0, 0, 1], radius: 0.2 }
    for (const args of [
      { viewpoint: 'viewport', roi },
      { viewpoint: 'camera', roi },
      { mode: 'sequence', viewpoint: 'custom', roi, seconds: 0.2, fps: 5 },
    ]) {
      const mark = backend.requests.length
      const out = await run('blender_see', args)
      expect(out.envelope?.error?.code).toBe('invalid_params')
      expect(requestsSince(mark).some((r: any) => r.path === '/view')).toBe(false)
    }
  })

  it('carries roi to the worker channel as from/look_at instead of dropping it', async () => {
    const mark = backend.requests.length
    await run('blender_see', { target: 'worker:w1', roi: { center: [1, 2, 3], radius: 0.5 } })
    const spec = requestsSince(mark).find((r: any) => r.path === '/worker')?.body?.spec
    expect(spec).toMatchObject({ viewpoint: 'custom', look_at: [1, 2, 3], ortho: false, lens: 50 })
    expect(Array.isArray(spec.from)).toBe(true)
    expect(spec.roi).toBeUndefined()
  })

  it('rejects roi on the worker viewport channel too', async () => {
    const mark = backend.requests.length
    const out = await run('blender_see', {
      target: 'worker:w2',
      viewpoint: 'viewport',
      roi: THIN_ROI,
    })
    expect(out.envelope?.error?.code).toBe('invalid_params')
    expect(requestsSince(mark).some((r: any) => r.path === '/worker')).toBe(false)
  })
})
