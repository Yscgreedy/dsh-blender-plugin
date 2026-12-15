/**
 * blender_see 的 roi 局部特写取景与分辨率不足告警（纯逻辑，可单测）。
 *
 * 为什么要有：`fit=object|scene` 只能框住整体；要看清一枚倒角或一条 0.2 mm 的缝，
 * 现在的做法是手写 from/look_at/lens 盲猜两次（先广角、再拉近），每猜一次等一轮出图。
 * roi 把"我要看这一块"变成一次调用：给包围盒或球心+半径，这里换算出近景机位；出图后
 * 再用同一套标定回答"这一帧到底读不读得出这块细节"，读不出就把**可直接喂回**的 roi 写进回执。
 *
 * 几何/单位口径与后端 `runtime/py/render/view_impl/diag.py` 的 `_fit_camera` / `_frame_metrics`
 * 逐条对齐（两处必须同口径，否则回执里算的像素数和真出的图对不上）：
 *   1 BU = 1 m；透视帧宽 = focus * sensor / lens；px_per_mm = 帧宽像素 / 帧宽毫米。
 * 所以 detail_px = 细节长度(BU) * 1000 * px_per_mm。
 *
 * 这里只做换算与判定，不发 HTTP、不碰 bpy：便于在 tests/unit 里逐条钉住数字。
 */
import { numTriple } from '../../host/http.js'
import { toolError } from '../errors.js'

export type Vector3 = [number, number, number]

/** 归一后的 roi：中心 + 三轴半长（bbox 直接换算，球就是三个相等的半长）。 */
export interface RoiBox {
  center: Vector3
  half: Vector3
}

/** 解析结果：包围盒 + 可选的观察方向（从中心指向相机）。 */
export interface RoiSpec {
  box: RoiBox
  direction?: Vector3
}

/** 结构化失败（与 tools/see/validate.ts 的 Failure 同形状；不 import 它以免成环）。 */
export interface RoiFailure {
  text: string
  envelope: unknown
}

/** 换算出的近景机位；ortho=false 时给 lens，true 时给 orthoScale。 */
export interface RoiFraming {
  roi: RoiBox
  from: Vector3
  lookAt: Vector3
  ortho: boolean
  lens?: number
  orthoScale?: number
  /** 近摄前角点小于默认 0.1 BU 时自动压低近裁剪面，避免 suggest.roi 裁成全白。 */
  clipStart?: number
}

export interface RoiDims {
  width: number
  height: number
}

export interface RoiFrameOpts extends RoiDims {
  lens?: unknown
  ortho?: boolean
  direction?: Vector3
}

/** 细节读出来的像素门槛（issue #17 PR2）。 */
export const MIN_DETAIL_PX = 8

/** 与后端 _fit_camera 的 fit_margin 默认值同值。 */
const FRAME_MARGIN = 1.15
/** Blender 默认画幅（36 mm 宽），与 view.py 的 sensor 默认同值。 */
const SENSOR_MM = 36
const DEFAULT_LENS = 50
const MIN_SPAN = 1e-6
/** 缺省观察方向：右前上 3/4，与后端 _fit_camera 的默认 frm=(center+[1,-1,0.8]) 同向。 */
export const DEFAULT_VIEW_DIR: Vector3 = [1, -1, 0.8]

const ROI_FIX =
  'roi 只接受 {bbox:[[x0,y0,z0],[x1,y1,z1]]} 或 {center:[x,y,z], radius}（可带 direction:[x,y,z]）'
export const ROI_CUSTOM_ONLY_FIX =
  'roi 是 viewpoint=custom 的局部特写取景；整窗口用 viewpoint=viewport，场景相机用 viewpoint=camera'

function fail(message: string, fix: string): RoiFailure {
  return toolError('invalid_params', message, fix) as unknown as RoiFailure
}

function isFailure(value: unknown): value is RoiFailure {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'text' in value
}

function given(value: unknown): boolean {
  return value !== undefined && value !== null && String(value).trim() !== ''
}

/**
 * 与 validate.ts 的 from/look_at 同口径（addon 的 _vec3）：先去 "[...]" / "(...)" 外壳，
 * 再按逗号/空白切三个数字；字符串、数组都收。
 */
export function parseVec3(value: unknown, field: string, fix: string): Vector3 | RoiFailure {
  let subject: unknown = typeof value === 'string' ? value.trim() : value
  if (typeof subject === 'string' && /^[[(].*[\])]$/.test(subject)) subject = subject.slice(1, -1)
  const nums = numTriple(subject)
  if (!nums || nums.length !== 3 || !nums.every((n) => Number.isFinite(n)))
    return fail(
      field + ' 需要 3 个数字，收到 ' + JSON.stringify(value === undefined ? null : value),
      fix,
    )
  return [nums[0], nums[1], nums[2]]
}

function asRecordLike(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  return raw as Record<string, unknown>
}

/** 两个角点 → 中心 + 三轴半长；容忍角点反序，拒绝退化（三点重合）盒。 */
function boxFromCorners(a: Vector3, b: Vector3): RoiBox | RoiFailure {
  const center: Vector3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
  const half: Vector3 = [
    Math.abs(a[0] - b[0]) / 2,
    Math.abs(a[1] - b[1]) / 2,
    Math.abs(a[2] - b[2]) / 2,
  ]
  if (!(Math.max(half[0], half[1], half[2]) > MIN_SPAN))
    return fail('roi 尺寸为 0（两个角点重合），没法取景', ROI_FIX)
  return { center, half }
}

function bboxBox(raw: unknown): RoiBox | RoiFailure {
  if (!Array.isArray(raw) || raw.length !== 2)
    return fail(
      'roi.bbox 需要两个角点 [[x0,y0,z0],[x1,y1,z1]]，收到 ' + JSON.stringify(raw ?? null),
      ROI_FIX,
    )
  const a = parseVec3(raw[0], 'roi.bbox[0]', ROI_FIX)
  if (isFailure(a)) return a
  const b = parseVec3(raw[1], 'roi.bbox[1]', ROI_FIX)
  if (isFailure(b)) return b
  return boxFromCorners(a, b)
}

function sphereBox(raw: unknown): RoiBox | RoiFailure {
  const rec = asRecordLike(raw)
  if (!rec) return fail('roi 需要对象：' + JSON.stringify(raw ?? null), ROI_FIX)
  const center = parseVec3(rec.center, 'roi.center', ROI_FIX)
  if (isFailure(center)) return center
  const radius = Number(rec.radius)
  if (!Number.isFinite(radius) || radius <= 0)
    return fail('roi.radius 需要正数，收到 ' + JSON.stringify(rec.radius ?? null), ROI_FIX)
  return { center, half: [radius, radius, radius] }
}

/**
 * roi 入参归一。缺省 → undefined（不发明默认值）；结构错 → 结构化 invalid_params。
 * 也收 JSON 字符串（framing 组嵌套时可能以字符串到达）。
 */
export function parseRoi(raw: unknown): RoiSpec | RoiFailure | undefined {
  if (!given(raw)) return undefined
  let subject: unknown = raw
  if (typeof subject === 'string') {
    try {
      subject = JSON.parse(subject)
    } catch {
      return fail('roi 不是合法 JSON：收到 ' + JSON.stringify(raw), ROI_FIX)
    }
  }
  const rec = asRecordLike(subject)
  if (!rec) return fail('roi 需要对象：' + JSON.stringify(subject ?? null), ROI_FIX)
  const direction =
    rec.direction === undefined ? undefined : parseVec3(rec.direction, 'roi.direction', ROI_FIX)
  if (direction && isFailure(direction)) return direction
  const hasBbox = rec.bbox !== undefined && rec.bbox !== null
  const hasCenter = rec.center !== undefined && rec.center !== null
  if (hasBbox && hasCenter) return fail('roi 的 bbox 与 center/radius 只能给一个', ROI_FIX)
  if (hasBbox) {
    const box = bboxBox(rec.bbox)
    if (isFailure(box)) return box
    return { box, direction: isFailure(direction) ? undefined : direction }
  }
  if (hasCenter) {
    const box = sphereBox(rec)
    if (isFailure(box)) return box
    return { box, direction: isFailure(direction) ? undefined : direction }
  }
  return fail('roi 需要 bbox 或 center+radius：' + JSON.stringify(subject), ROI_FIX)
}

/** viewpoint 不是 custom 时给结构化拒绝（roi 不静默失效）。 */
export function roiOutsideCustom(viewpoint: string, raw: unknown): RoiFailure | null {
  if (!given(raw)) return null
  if (viewpoint === 'custom') return null
  return fail('viewpoint=' + viewpoint + ' 不接受 roi', ROI_CUSTOM_ONLY_FIX)
}

function r6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

/** 把方向归一；长度为 0 时返回 null（调用方按非法方向处理）。 */
function unit(v: Vector3): Vector3 | null {
  const n = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
  if (!(n > MIN_SPAN)) return null
  return [v[0] / n, v[1] / n, v[2] / n]
}

function cross(a: Vector3, b: Vector3): Vector3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

/**
 * 相机基（与后端 _fit_camera 同序）：forward = 从相机指向中心 = -direction；
 * right = forward × 世界 up；true_up = right × forward。
 */
function basis(dir: Vector3): { forward: Vector3; right: Vector3; up: Vector3 } | null {
  const forward = unit([-dir[0], -dir[1], -dir[2]])
  if (!forward) return null
  const right = unit(cross(forward, [0, 0, 1])) ?? ([1, 0, 0] as Vector3)
  const up = unit(cross(right, forward)) ?? ([0, 0, 1] as Vector3)
  return { forward, right, up }
}

function dot3(a: Vector3, b: Vector3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/** 轴对齐盒在某一基向量上的投影宽度（半长 × 该轴分量 的绝对值求和 × 2）。 */
function projected(half: Vector3, axis: Vector3): number {
  return (
    2 * (Math.abs(half[0] * axis[0]) + Math.abs(half[1] * axis[1]) + Math.abs(half[2] * axis[2]))
  )
}

/**
 * 透视下逐角点求最小相机距离：保证 8 个角点都在相机前方且真实透视投影落在
 * [-1/FRAME_MARGIN, 1/FRAME_MARGIN] 内（避免忽略 depth/2 导致近端角点裁出画幅）。
 */
function perspectiveDistance(
  half: Vector3,
  b: { forward: Vector3; right: Vector3; up: Vector3 },
  tanHalfX: number,
  aspect: number,
): number {
  const tanHalfY = Math.max(1e-6, tanHalfX / aspect)
  let minDist = MIN_SPAN
  for (const sx of [-1, 1])
    for (const sy of [-1, 1])
      for (const sz of [-1, 1]) {
        const p: Vector3 = [half[0] * sx, half[1] * sy, half[2] * sz]
        const cx = Math.abs(dot3(p, b.right))
        const cy = Math.abs(dot3(p, b.up))
        const cz = dot3(p, b.forward)
        const need = Math.max((cx * FRAME_MARGIN) / tanHalfX, (cy * FRAME_MARGIN) / tanHalfY)
        minDist = Math.max(minDist, need - cz, MIN_SPAN - cz)
      }
  return minDist
}

/**
 * roi → 近景 from/look_at(/lens 或 ortho_scale)。
 *
 * 为什么正交默认关：特写的目的是"看清细节"，透视近摄会带透视变形；但焦点距离由 roi 尺寸
 * 决定，先给定 lens 再算距离才不会把相机塞进几何里。要正交就显式 ortho=true。
 */
export function roiFraming(roi: RoiBox, opts: RoiFrameOpts): RoiFraming | RoiFailure {
  const width = Number(opts.width) > 0 ? Number(opts.width) : 1024
  const height = Number(opts.height) > 0 ? Number(opts.height) : 576
  const lens = opts.lens === undefined ? DEFAULT_LENS : Number(opts.lens)
  if (!Number.isFinite(lens) || lens <= 0)
    return fail(
      'roi 与 lens 组合不合法：lens 需要正数，收到 ' + JSON.stringify(opts.lens ?? null),
      ROI_FIX,
    )
  const dir = opts.direction === undefined ? DEFAULT_VIEW_DIR : opts.direction
  const unitDir = unit(dir)
  if (!unitDir) return fail('roi.direction 不能是零向量', ROI_FIX)
  const b = basis(unitDir)
  if (!b) return fail('roi.direction 不能是零向量', ROI_FIX)
  const wBox = projected(roi.half, b.right)
  const hBox = projected(roi.half, b.up)
  const depth = projected(roi.half, b.forward)
  const aspect = width / height
  const needW = Math.max(wBox, hBox * aspect)
  let distance: number
  let orthoScale: number | undefined
  if (opts.ortho) {
    // 与后端 _fit_camera 同口径：ortho_scale 是帧的**长边**（w>=h 时等于帧宽，否则等于帧高）
    const sx = width >= height ? needW : Math.max(hBox, wBox / aspect)
    orthoScale = Math.max(0.001, sx * FRAME_MARGIN)
    distance = Math.max(0.001, depth * 1.5 + Math.max(wBox, hBox) * 2)
  } else {
    const tanHalfX = Math.max(1e-6, (SENSOR_MM * 0.5) / lens)
    distance = perspectiveDistance(roi.half, b, tanHalfX, aspect)
  }
  const minCornerZ = distance - depth * 0.5
  const clipStart =
    minCornerZ < 0.1 ? r6(Math.max(1e-4, Math.min(0.05, minCornerZ * 0.25))) : undefined
  const c = roi.center
  const from: Vector3 = [
    r6(c[0] + unitDir[0] * distance),
    r6(c[1] + unitDir[1] * distance),
    r6(c[2] + unitDir[2] * distance),
  ]
  const extra = clipStart === undefined ? {} : { clipStart }
  if (orthoScale !== undefined)
    return {
      roi,
      from,
      lookAt: [r6(c[0]), r6(c[1]), r6(c[2])],
      ortho: true,
      orthoScale: r6(orthoScale),
      ...extra,
    }
  return { roi, from, lookAt: [r6(c[0]), r6(c[1]), r6(c[2])], ortho: false, lens, ...extra }
}

/**
 * roi 与显式机位互斥：给了 from/look_at/fit/ortho_scale 还带 roi，就是两种取景口径同时生效。
 * 这里给结构化 invalid_params，不静默让一边覆盖另一边。
 */
export function roiPlan(
  args: Record<string, unknown>,
  dims: RoiDims,
  viewpoint?: string,
): RoiFraming | RoiFailure | undefined {
  const spec = parseRoi(args.roi)
  if (spec === undefined) return undefined
  if (isFailure(spec)) return spec
  if (viewpoint !== undefined && viewpoint !== 'custom')
    return fail('viewpoint=' + viewpoint + ' 不接受 roi', ROI_CUSTOM_ONLY_FIX)
  if (given(args.from) || given(args.look_at))
    return fail(
      'roi 与显式 from/look_at 不能同时给（roi 自己换算近景机位）',
      '二选一：给 roi 让工具换算；或自己给 from/look_at。要换观察方向给 roi.direction',
    )
  if (given(args.fit) || given(args.fit_object))
    return fail(
      'roi 与 fit/fit_object 不能同时给（一个是局部特写、一个是整体取景）',
      '二选一：局部看细节用 roi；框住整体用 fit=object|scene|<对象名>',
    )
  if (given(args.ortho_scale))
    return fail(
      'roi 与 ortho_scale 不能同时给（正交档的尺度由 roi 换算）',
      '要自己定正交尺度就改用 from/look_at + ortho=true + ortho_scale',
    )
  return roiFraming(spec.box, {
    width: dims.width,
    height: dims.height,
    lens: args.lens,
    ortho: args.ortho === undefined ? false : !!args.ortho,
    direction: spec.direction,
  })
}

/**
 * roi 的最窄一档（BU）。厚度为 0 的轴（平面 roi）不参与：否则建议的半径会是 0，
 * 喂不回去，等于没建议。
 */
export function detailSpan(roi: RoiBox): number {
  const spans = roi.half.map((h) => 2 * Math.abs(h)).filter((s) => s > MIN_SPAN)
  return spans.length ? Math.min(...spans) : 0
}

/** 该细节在当前标定下大约占多少像素；没有标定 / 细节为 0 时返回 null（不编数字）。 */
export function estimateDetailPx(roi: RoiBox, pxPerMm: unknown): number | null {
  const ppm = Number(pxPerMm)
  if (!Number.isFinite(ppm) || ppm <= 0) return null
  const span = detailSpan(roi)
  if (!(span > 0)) return null
  return span * 1000 * ppm
}

export interface ResolutionWarning {
  code: 'roi_below_resolution' | 'scene_below_resolution'
  estimated_px: number
  threshold_px: number
  detail_mm: number
  px_per_mm: number
  source?: 'roi' | 'scene_bbox' | 'fit'
  suggest: {
    roi: { center: Vector3; radius: number }
    estimated_px: number
  }
  why: string
  hint: string
}

/**
 * 细节像素不足的结构化告警。
 *
 * 口径：detail_px = roi 最窄一档(BU) × 1000 × 该帧 px_per_mm（后端 _frame_metrics 的标定）。
 * 低于 8 px 就说明这一帧读不出这块细节，而不是模型看不清 —— 所以回执要给出"下一次怎么出"：
 * 把 roi 收到该细节的尺寸（center 不变、radius = 最窄档/2），喂回去后该细节约撑满画面。
 * 没有标定（px_per_mm 缺失）时返回 null：宁可不写，也不给一句假话。
 */
export function roiResolutionWarning(
  roi: RoiBox | undefined,
  pxPerMm: unknown,
  dims: RoiDims,
): ResolutionWarning | null {
  if (!roi) return null
  const est = estimateDetailPx(roi, pxPerMm)
  if (est === null || est >= MIN_DETAIL_PX) return null
  const width = Math.max(0, Math.round(Number(dims.width) || 0))
  if (!(width > 0)) return null
  const span = detailSpan(roi)
  const radius = Math.max(span / 2, MIN_SPAN)
  // 保守估计：细节撑满画面宽再留 1.15 的取景余量
  const suggestedPx = Math.max(1, Math.round(width / FRAME_MARGIN))
  return {
    code: 'roi_below_resolution',
    estimated_px: Number(est.toFixed(2)),
    threshold_px: MIN_DETAIL_PX,
    detail_mm: Number((span * 1000).toFixed(4)),
    px_per_mm: Number(Number(pxPerMm).toFixed(4)),
    suggest: {
      roi: {
        center: [r6(roi.center[0]), r6(roi.center[1]), r6(roi.center[2])],
        radius: r6(radius),
      },
      estimated_px: suggestedPx,
    },
    why:
      'roi 最窄一档约 ' +
      est.toFixed(1) +
      ' px（阈值 ' +
      MIN_DETAIL_PX +
      ' px）：这一帧读不出该细节',
    hint: '照 suggest.roi 再出一次：中心不变、半径收到细节尺寸，该细节约 ' + suggestedPx + ' px',
  }
}

/** 可见目标：中心 + 目标尺寸（BU，最长边）+ 来源（fit 目标优先于整场景 bbox）。 */
export interface ResolutionTarget {
  center: Vector3
  size: number
  source: 'scene_bbox' | 'fit'
}

function vecFrom(raw: unknown): Vector3 | null {
  if (!Array.isArray(raw) || raw.length < 3) return null
  const v = raw.slice(0, 3).map((x) => Number(x))
  return v.every((x) => Number.isFinite(x)) ? [v[0], v[1], v[2]] : null
}

function targetFromBox(raw: unknown, source: 'scene_bbox' | 'fit'): ResolutionTarget | null {
  const rec = asRecordLike(raw)
  if (!rec) return null
  const lo = vecFrom(rec.min)
  const hi = vecFrom(rec.max)
  let center = vecFrom(rec.center)
  if (!center && lo && hi) center = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2]
  if (!center) return null
  const spanNum = Number(rec.span)
  let size = Number.isFinite(spanNum) && spanNum > 0 ? spanNum : 0
  if (!(size > 0)) {
    const spanVec = Array.isArray(rec.span) ? rec.span.map((x) => Number(x)) : []
    if (spanVec.length >= 3 && spanVec.every((x) => Number.isFinite(x)))
      size = Math.max(spanVec[0], spanVec[1], spanVec[2])
  }
  if (!(size > 0) && lo && hi) size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
  return size > MIN_SPAN ? { center, size, source } : null
}

/** 从回执 meta 里挑可见目标：显式 fit 的 bbox 优先，其次整场景 scene_bbox。 */
export function resolutionTarget(meta: unknown): ResolutionTarget | null {
  const rec = asRecordLike(meta)
  if (!rec) return null
  const fit = asRecordLike(rec.fit)
  const fitBox = fit ? asRecordLike(fit.bbox) : null
  const fromFit = targetFromBox(fitBox, 'fit')
  if (fromFit) return fromFit
  return targetFromBox(rec.scene_bbox, 'scene_bbox')
}

function warningForTarget(
  target: ResolutionTarget,
  pxPerMm: unknown,
  dims: RoiDims,
): ResolutionWarning | null {
  const ppm = Number(pxPerMm)
  if (!Number.isFinite(ppm) || ppm <= 0) return null
  const width = Math.max(0, Math.round(Number(dims.width) || 0))
  if (!(width > 0)) return null
  const est = target.size * 1000 * ppm
  if (!(est > 0) || est >= MIN_DETAIL_PX) return null
  const radius = Math.max(target.size / 2, MIN_SPAN)
  const suggestedPx = Math.max(1, Math.round(width / FRAME_MARGIN))
  const center: Vector3 = [r6(target.center[0]), r6(target.center[1]), r6(target.center[2])]
  return {
    code: 'scene_below_resolution',
    source: target.source,
    estimated_px: Number(est.toFixed(2)),
    threshold_px: MIN_DETAIL_PX,
    detail_mm: Number((target.size * 1000).toFixed(4)),
    px_per_mm: Number(ppm.toFixed(4)),
    suggest: { roi: { center, radius: r6(radius) }, estimated_px: suggestedPx },
    why:
      '可见目标（' +
      target.source +
      '）约 ' +
      est.toFixed(1) +
      ' px（阈值 ' +
      MIN_DETAIL_PX +
      ' px）：这一帧读不出目标细节',
    hint: '照 suggest.roi 再出一次做特写：中心不变、半径收到目标尺寸，约 ' + suggestedPx + ' px',
  }
}

/**
 * 通用分辨率不足入口（无显式 roi 时）：用后端标定 px_per_mm 与可见目标尺寸估算。
 * 没有 px_per_mm / 没有 fit·scene_bbox 可用的尺寸时返回 null —— 不猜数字。
 */
export function sceneResolutionWarning(
  meta: unknown,
  pxPerMm: unknown,
  dims: RoiDims,
): ResolutionWarning | null {
  const target = resolutionTarget(meta)
  return target ? warningForTarget(target, pxPerMm, dims) : null
}
