/**
 * roi 局部特写取景与分辨率不足告警（issue #17 PR2）的纯逻辑单测。
 *
 * 为什么值得单测：roi 的换算结果是"相机站在哪"，错了不会报错 —— 只出一张构图离谱的图，
 * 然后就是一轮又一轮的盲猜。所以这里不比对常量，而是**把 8 个角点重新投影回画面**，
 * 断言它们真的落在画幅里（≈1/1.15 的取景余量），且不是一张广角片。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_VIEW_DIR,
  MIN_DETAIL_PX,
  detailSpan,
  estimateDetailPx,
  parseRoi,
  roiFraming,
  roiResolutionWarning,
  type RoiBox,
  type RoiFraming,
} from '../../../src/tools/see/roi.js'
import { validate } from '../../../src/tools/see/validate.js'

const SENSOR_MM = 36

type Vec = number[]

function sub(a: Vec, b: Vec): Vec {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

function dot(a: Vec, b: Vec): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function cross(a: Vec, b: Vec): Vec {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function unit(v: Vec): Vec | null {
  const n = Math.hypot(v[0], v[1], v[2])
  return n > 1e-9 ? [v[0] / n, v[1] / n, v[2] / n] : null
}

/** 相机基：forward = look_at - from（与 roi.ts 的 basis 同序）。 */
function cameraBasis(f: RoiFraming) {
  const forward = unit(sub(f.lookAt, f.from)) ?? [0, 0, -1]
  const right = unit(cross(forward, [0, 0, 1])) ?? [1, 0, 0]
  const up = unit(cross(right, forward)) ?? [0, 0, 1]
  return { forward, right, up }
}

/** 该机位下的 px/mm（后端 _frame_metrics 同口径：帧宽 = focus*sensor/lens 或 ortho_scale）。 */
function ppmFor(f: RoiFraming, dims: { width: number; height: number }): number {
  if (f.ortho) return dims.width / ((f.orthoScale ?? 1) * 1000)
  const focus = Math.hypot(...(sub(f.lookAt, f.from) as [number, number, number]))
  const frameW = (focus * SENSOR_MM) / (f.lens ?? 50)
  return dims.width / (frameW * 1000)
}

/** 把 roi 的 8 个角点按真实透视深度投影回画面：返回最大的 |ndc|（<=1 表示全在画幅内）。 */
function maxNdc(box: RoiBox, f: RoiFraming, dims: { width: number; height: number }): number {
  const b = cameraBasis(f)
  const tanHalfX = SENSOR_MM / 2 / (f.lens ?? 50)
  let worst = 0
  for (const sx of [-1, 1])
    for (const sy of [-1, 1])
      for (const sz of [-1, 1]) {
        const p = [
          box.center[0] + box.half[0] * sx,
          box.center[1] + box.half[1] * sy,
          box.center[2] + box.half[2] * sz,
        ]
        const v = sub(p, f.from)
        const z = dot(v, b.forward)
        expect(z, 'roi 的角点必须在相机前方').toBeGreaterThan(0)
        const halfW = f.ortho ? (f.orthoScale ?? 1) / 2 : z * tanHalfX
        const halfH = (halfW * dims.height) / dims.width
        worst = Math.max(worst, Math.abs(dot(v, b.right) / halfW), Math.abs(dot(v, b.up) / halfH))
      }
  return worst
}

const DIMS = { width: 1024, height: 576 }

function box(raw: unknown): RoiBox {
  const spec = parseRoi(raw)
  if (!spec || 'text' in spec) throw new Error('roi 没解析出来：' + JSON.stringify(raw))
  return spec.box
}

function framingOf(raw: unknown, opts: Record<string, unknown> = {}): RoiFraming {
  const spec = parseRoi(raw)
  if (!spec || 'text' in spec) throw new Error('roi 没解析出来：' + JSON.stringify(raw))
  // 与 roiPlan 同一条路径：roi.direction 经 opts.direction 传进换算
  const f = roiFraming(spec.box, { ...DIMS, direction: spec.direction, ...opts })
  if ('text' in f) throw new Error('roi 没换算出来：' + JSON.stringify(raw))
  return f
}

describe('roi parsing: bbox / center+radius 两种写法', () => {
  it('bbox 两个角点 → 中心 + 三轴半长（角点反序也归一）', () => {
    expect(
      box({
        bbox: [
          [0, 0, 0],
          [1, 2, 3],
        ],
      }),
    ).toEqual({
      center: [0.5, 1, 1.5],
      half: [0.5, 1, 1.5],
    })
    expect(
      box({
        bbox: [
          [1, 2, 3],
          [0, 0, 0],
        ],
      }),
    ).toEqual({
      center: [0.5, 1, 1.5],
      half: [0.5, 1, 1.5],
    })
  })

  it('bbox 也收字符串角点（与 from/look_at 同一套 parser）', () => {
    expect(box({ bbox: ['0, 0, 0', '0.2 -0.4 1'] })).toEqual({
      center: [0.1, -0.2, 0.5],
      half: [0.1, 0.2, 0.5],
    })
  })

  it('center+radius → 三个相等的半长；roi 也能是 JSON 字符串', () => {
    expect(box({ center: [1, 2, 3], radius: 0.25 })).toEqual({
      center: [1, 2, 3],
      half: [0.25, 0.25, 0.25],
    })
    expect(box('{"center":[0,0,1],"radius":0.5}')).toEqual({
      center: [0, 0, 1],
      half: [0.5, 0.5, 0.5],
    })
  })

  it('direction 是可选的观察方向（从中心指向相机）', () => {
    const spec = parseRoi({ center: [0, 0, 0], radius: 1, direction: [0, -1, 0] })
    if (!spec || 'text' in spec) throw new Error('unwrap')
    expect(spec.direction).toEqual([0, -1, 0])
  })

  it('缺省 roi 保持 undefined（不发明默认值）', () => {
    expect(parseRoi(undefined)).toBeUndefined()
    expect(parseRoi(null)).toBeUndefined()
    expect(parseRoi('  ')).toBeUndefined()
  })

  it('结构错一律结构化 invalid_params，并回显收到的值', () => {
    const bad: unknown[] = [
      { bbox: [[0, 0, 0]] },
      {
        bbox: [
          [0, 0, 0],
          [0, 0, 0],
        ],
      },
      {
        bbox: [
          [0, 0, 0],
          [1, 1, 'x'],
        ],
      },
      { center: [0, 0, 0] },
      { center: [0, 0, 0], radius: 0 },
      { center: [0, 0, 0], radius: -1 },
      {
        center: [0, 0, 0],
        radius: 1,
        bbox: [
          [0, 0, 0],
          [1, 1, 1],
        ],
      },
      { center: [0, 0], radius: 1 },
      { radius: 1 },
      'not-json',
      42,
    ]
    for (const raw of bad) {
      const out = parseRoi(raw)
      expect(out, JSON.stringify(raw)).toBeTruthy()
      if (!out || typeof out === 'string' || Array.isArray(out)) throw new Error('unwrap')
      if (!('text' in out)) throw new Error('应当是失败：' + JSON.stringify(raw))
      expect(out.text, JSON.stringify(raw)).toContain('invalid_params')
    }
  })
})

describe('roi framing: 换算近景机位', () => {
  it('透视：角点全部落在画幅内，且是特写而不是广角', () => {
    const f = framingOf({
      bbox: [
        [0, 0, 0],
        [1, 1, 1],
      ],
    })
    expect(f.lookAt).toEqual([0.5, 0.5, 0.5])
    expect(f.ortho).toBe(false)
    expect(f.lens).toBe(50)
    expect(f.orthoScale).toBeUndefined()
    // 方向 = 缺省 3/4 视角：from 在 center 的 +x/-y/+z 一侧
    const d = unit(sub(f.from, f.lookAt)) as Vec
    const expectDir = unit([...DEFAULT_VIEW_DIR])
    expect(d[0]).toBeCloseTo(expectDir![0], 5)
    expect(d[1]).toBeCloseTo(expectDir![1], 5)
    expect(d[2]).toBeCloseTo(expectDir![2], 5)
    const ndc = maxNdc(
      box({
        bbox: [
          [0, 0, 0],
          [1, 1, 1],
        ],
      }),
      f,
      DIMS,
    )
    expect(ndc).toBeLessThanOrEqual(1)
    expect(ndc).toBeGreaterThan(0.55)
  })

  it('方向由 roi.direction 决定（换一侧看不等于重写 from/look_at）', () => {
    const f = framingOf({ center: [0, 0, 1], radius: 0.2, direction: [0, -1, 0] })
    const d = unit(sub(f.from, f.lookAt)) as Vec
    expect(d[0]).toBeCloseTo(0, 6)
    expect(d[1]).toBeCloseTo(-1, 6)
    expect(d[2]).toBeCloseTo(0, 6)
    expect(f.lookAt).toEqual([0, 0, 1])
  })

  it('正交：给 ortho_scale，不给 lens；相机站在几何之外', () => {
    const f = framingOf({ center: [0, 0, 0], radius: 0.5 }, { ortho: true })
    expect(f.ortho).toBe(true)
    expect(typeof f.orthoScale).toBe('number')
    expect(f.lens).toBeUndefined()
    const focus = Math.hypot(...(sub(f.lookAt, f.from) as [number, number, number]))
    expect(focus).toBeGreaterThan(0.5)
    const ndc = maxNdc(box({ center: [0, 0, 0], radius: 0.5 }), f, DIMS)
    expect(ndc).toBeLessThanOrEqual(1)
    expect(ndc).toBeGreaterThan(0.5)
  })

  it('1:1 画幅下同样框得住（比例参与换算）', () => {
    const dims = { width: 1024, height: 1024 }
    const b = box({
      bbox: [
        [-1, -0.2, -1],
        [1, 0.2, 1],
      ],
    })
    const f = roiFraming(b, { ...dims, lens: 85 })
    if ('text' in f) throw new Error('unwrap')
    const ndc = maxNdc(b, f, dims)
    expect(ndc).toBeLessThanOrEqual(1)
    expect(ndc).toBeGreaterThan(0.5)
  })

  it('广角镜头（24mm/18mm）与纵深细长体在真实透视下角点全部落在画幅内', () => {
    const cube = box({
      bbox: [
        [0, 0, 0],
        [1, 1, 1],
      ],
    })
    for (const lens of [50, 24, 18]) {
      const f = roiFraming(cube, { ...DIMS, lens })
      if ('text' in f) throw new Error('unwrap')
      expect(maxNdc(cube, f, DIMS), 'lens=' + lens).toBeLessThanOrEqual(1)
    }
    const beam = box({
      bbox: [
        [-0.25, -2, -0.25],
        [0.25, 2, 0.25],
      ],
    })
    const fb = roiFraming(beam, { ...DIMS, lens: 50 })
    if ('text' in fb) throw new Error('unwrap')
    expect(maxNdc(beam, fb, DIMS)).toBeLessThanOrEqual(1)
  })

  it('3mm 极近特写自动压低 clipStart，避免被默认 0.1 BU 近裁剪面裁成全白', () => {
    const f = framingOf({ center: [0.025, 0.0015, 0.01], radius: 0.0015 })
    expect(f.clipStart).toBeDefined()
    expect(f.clipStart).toBeLessThan(0.01)
    expect(f.clipStart).toBeGreaterThan(0)
  })

  it('lens 非法 / 零向量方向 → 结构化失败', () => {
    const badLens = roiFraming(box({ center: [0, 0, 0], radius: 1 }), { ...DIMS, lens: 0 })
    if (!('text' in badLens)) throw new Error('应当是失败')
    expect(badLens.text).toContain('lens')
    const zeroDir = roiFraming(box({ center: [0, 0, 0], radius: 1 }), {
      ...DIMS,
      direction: [0, 0, 0],
    })
    if (!('text' in zeroDir)) throw new Error('应当是失败')
    expect(zeroDir.text).toContain('direction')
  })
})

describe('validate: roi 进入 custom plan', () => {
  it('只给 roi 就推断 viewpoint=custom，并把机位写进 plan', () => {
    const plan = validate({
      roi: {
        bbox: [
          [0, 0, 0],
          [1, 1, 1],
        ],
      },
    })
    expect('text' in plan).toBe(false)
    if ('text' in plan || plan.kind !== 'frame') throw new Error('unwrap')
    expect(plan.viewpoint).toBe('custom')
    expect(Array.isArray(plan.from)).toBe(true)
    expect(plan.lookAt).toEqual([0.5, 0.5, 0.5])
    expect(plan.lens).toBe(50)
    expect(plan.ortho).toBe(false)
    expect(plan.roi).toEqual({ center: [0.5, 0.5, 0.5], half: [0.5, 0.5, 0.5] })
  })

  it('roi + ortho=true 走正交档：plan 里是 orthoScale 而不是 lens', () => {
    const plan = validate({
      viewpoint: 'custom',
      roi: { center: [0, 0, 1], radius: 0.2 },
      ortho: true,
    })
    if ('text' in plan || plan.kind !== 'frame') throw new Error('unwrap')
    expect(plan.ortho).toBe(true)
    expect(typeof plan.orthoScale).toBe('number')
    expect(plan.lens).toBeUndefined()
  })

  it('roi 与显式 from/look_at/fit/ortho_scale 同时给 → 结构化 invalid_params（不静默覆盖）', () => {
    const roi = { center: [0, 0, 1], radius: 0.2 }
    const cases: Array<Record<string, unknown>> = [
      { viewpoint: 'custom', roi, from: '4,-4,3' },
      { viewpoint: 'custom', roi, look_at: '0,0,1' },
      { viewpoint: 'custom', roi, from: '4,-4,3', look_at: '0,0,1' },
      { viewpoint: 'custom', roi, fit: 'object' },
      { viewpoint: 'custom', roi, fit_object: 'Cube' },
      { viewpoint: 'custom', roi, ortho: true, ortho_scale: 3 },
    ]
    for (const args of cases) {
      const out = validate(args)
      expect('text' in out, JSON.stringify(args)).toBe(true)
      if (!('text' in out)) continue
      expect(out.text).toContain('invalid_params')
      expect(out.text).toContain('roi')
      const envelope = out.envelope as { error?: { code?: string } }
      expect(envelope.error?.code).toBe('invalid_params')
    }
  })

  it('roi 是 custom 专属：viewport / camera / sequence 收到它就拒绝（语义不变）', () => {
    const roi = { center: [0, 0, 1], radius: 0.2 }
    const viewport = validate({ viewpoint: 'viewport', roi })
    expect('text' in viewport).toBe(true)
    const camera = validate({ viewpoint: 'camera', roi })
    expect('text' in camera).toBe(true)
    const sequence = validate({ mode: 'sequence', viewpoint: 'custom', roi })
    expect('text' in sequence).toBe(true)
    // fit 的老行为不受影响
    const fit = validate({ viewpoint: 'custom', fit: 'object' })
    expect('text' in fit).toBe(false)
    if (!('text' in fit) && fit.kind === 'frame') {
      expect(fit.fit).toBe('object')
      expect(fit.roi).toBeUndefined()
    }
  })
})

describe('resolution warning: 细节像素不足', () => {
  const thin = {
    bbox: [
      [0, 0, 0],
      [0.05, 0.003, 0.02],
    ],
  } // 3 mm 的最窄档

  it('detailSpan 取最窄一档；厚度为 0 的轴不参与（否则建议半径是 0）', () => {
    expect(detailSpan(box(thin))).toBeCloseTo(0.003, 12)
    expect(
      detailSpan(
        box({
          bbox: [
            [0, 0, 0],
            [0.01, 0.01, 0],
          ],
        }),
      ),
    ).toBeCloseTo(0.01, 12)
  })

  it('estimateDetailPx：BU → mm → px（1 BU = 1 m）', () => {
    expect(estimateDetailPx(box(thin), 0.5)).toBeCloseTo(1.5, 9)
    expect(estimateDetailPx(box(thin), 10)).toBeCloseTo(30, 9)
    // 没有标定就不编数字
    expect(estimateDetailPx(box(thin), undefined)).toBeNull()
    expect(estimateDetailPx(box(thin), 0)).toBeNull()
    expect(estimateDetailPx(box(thin), 'junk')).toBeNull()
  })

  it('低于 8 px 触发告警，且字段齐全、建议 roi 与中心一致', () => {
    const b = box(thin)
    const warn = roiResolutionWarning(b, 0.5, DIMS)
    if (!warn) throw new Error('应当告警')
    expect(warn.code).toBe('roi_below_resolution')
    expect(warn.threshold_px).toBe(MIN_DETAIL_PX)
    expect(warn.estimated_px).toBeCloseTo(1.5, 2)
    expect(warn.detail_mm).toBeCloseTo(3, 6)
    expect(warn.px_per_mm).toBeCloseTo(0.5, 6)
    expect(warn.suggest.roi.center).toEqual(b.center)
    expect(warn.suggest.roi.radius).toBeCloseTo(0.0015, 9)
    expect(warn.suggest.estimated_px).toBe(Math.round(1024 / 1.15))
    expect(warn.why).toContain('8')
  })

  it('恰好 8 px 不告警，7.9 px 告警（阈值是"低于"）', () => {
    // 3 mm * ppm = 8  →  ppm = 8/3
    expect(roiResolutionWarning(box(thin), 8 / 3, DIMS)).toBeNull()
    const just = roiResolutionWarning(box(thin), 7.9 / 3, DIMS)
    expect(just).not.toBeNull()
  })

  it('px 够（>=8）就不告警：正常特写不该被噪声打扰', () => {
    expect(roiResolutionWarning(box(thin), 10, DIMS)).toBeNull()
    expect(roiResolutionWarning(box({ center: [0, 0, 1], radius: 0.2 }), 2, DIMS)).toBeNull()
  })

  it('没有 roi / 没有标定 / 没有画幅宽度时都不写（宁可不写，也别给假话）', () => {
    expect(roiResolutionWarning(undefined, 0.5, DIMS)).toBeNull()
    expect(roiResolutionWarning(box(thin), undefined, DIMS)).toBeNull()
    expect(roiResolutionWarning(box(thin), 0.5, { width: 0, height: 0 })).toBeNull()
  })

  it('建议的 roi 能直接喂回 validate，并按新标定算出 >=8 px（闭环）', () => {
    const b = box(thin)
    const warn = roiResolutionWarning(b, 0.5, DIMS)
    if (!warn) throw new Error('应当告警')
    const plan = validate({ roi: warn.suggest.roi })
    expect('text' in plan).toBe(false)
    if ('text' in plan || plan.kind !== 'frame') throw new Error('unwrap')
    expect(plan.viewpoint).toBe('custom')
    expect(plan.roi).toBeTruthy()
    const reframed = roiFraming(plan.roi as RoiBox, {
      width: DIMS.width,
      height: DIMS.height,
      lens: plan.lens,
      ortho: plan.ortho,
    })
    if ('text' in reframed) throw new Error('unwrap')
    const ppm = ppmFor(reframed, DIMS)
    const est = estimateDetailPx(plan.roi as RoiBox, ppm) as number
    expect(est).toBeGreaterThanOrEqual(MIN_DETAIL_PX)
    // 喂回之后不该再告警
    expect(roiResolutionWarning(plan.roi as RoiBox, ppm, DIMS)).toBeNull()
  })
})
