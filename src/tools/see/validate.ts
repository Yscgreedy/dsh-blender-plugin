/**
 * blender_see 的参数校验：viewpoint / mode / 固定档位 / 各视角专属参数。
 *
 * 拆成小函数是为了守住函数预算；语义来自 tool-surface spec。校验失败返回
 * toolError envelope（{ text, envelope }），execute 层原样返回给模型。
 */
import { text } from '../../contracts/dynamic.js'
import { toolError } from '../errors.js'
import { mergeNestedArgs } from '../spec.js'
import { parseVec3, roiOutsideCustom, roiPlan, type RoiBox } from './roi.js'

const ASPECT_SIZES: Record<string, [number, number]> = {
  '1:1': [1, 1],
  '4:3': [4, 3],
  '16:9': [16, 9],
}
const MAX_SIZES: Record<string, number[]> = {
  '1:1': [544, 768, 1024, 1280],
  '4:3': [640, 960, 1280],
  '16:9': [1024, 1152, 1280],
}
const CAMERA_MAX_SIZES = [544, 768, 1024, 1280]
const DEFAULT_ASPECT = '16:9'

const CUSTOM_ONLY = ['lens', 'ortho', 'ortho_scale', 'fit', 'fit_object'] as const

/**
 * 文档口径的 shading 枚举（docs/操作教程.md）。
 *
 * 现场 bug（Case 05）：这里原来把 shading 原样透传，worker 侧判
 * `spec.get("shading") == "MATERIAL"`，于是 shading="material" 悄悄退化成
 * Workbench SINGLE 灰模 —— 参数收下了、效果没生效、回执也不说。现在入参按枚举
 * 归一（大小写不敏感），非法值直接 invalid_params，不静默、不猜近义词。
 */
const SHADING_VALUES = ['WIREFRAME', 'SOLID', 'MATERIAL', 'RENDERED'] as const
export type Shading = (typeof SHADING_VALUES)[number]
const SHADING_FIX =
  'shading 只接受 WIREFRAME | SOLID | MATERIAL | RENDERED（大小写不敏感，会归一为大写）；' +
  '要材质颜色给 MATERIAL，不给就按 Workbench 单色出图'
const PRESET_VALUES = ['inspection'] as const
export type Preset = (typeof PRESET_VALUES)[number]
const PRESET_FIX =
  'preset 只接受 inspection（临时高对比检视：Cavity + 轮廓线 + 灰模；出图后逐项还原并回读校验）；不要与 shading/overlays 同时给'
const ASPECT_FIX =
  'aspect=1:1|4:3|16:9；max_size 必须是对应比例的固定档位（1:1: 544/768/1024/1280；4:3: 640/960/1280；16:9: 1024/1152/1280）'
const VEC_FIX = '写法 from="7,-7,5" / "7, -7, 5" / [7,-7,5]（世界坐标 x,y,z，三个数字）'

export interface Dims {
  aspect: string
  maxSize: number
  width: number
  height: number
}

export interface FramePlan {
  kind: 'frame'
  viewpoint: 'viewport' | 'custom' | 'camera'
  dims?: Dims
  full?: boolean
  area?: number
  camera?: string
  from?: number[]
  lookAt?: number[]
  lens?: number
  ortho?: boolean
  orthoScale?: number
  fit?: string
  /** 局部特写 roi（viewpoint=custom 才有）；capture 用它做分辨率不足告警。 */
  roi?: RoiBox
  clipStart?: number
  shading?: string
  overlays?: boolean
  diagnostics?: boolean
  /** #17 PR3：只读高对比检视预设（出图后无痕还原并回读校验）。 */
  preset?: string
  force: boolean
}

export interface SequencePlan {
  kind: 'sequence'
  viewpoint: 'viewport' | 'custom'
  dims: Dims
  from?: number[]
  lookAt?: number[]
  lens?: number
  ortho?: boolean
  orthoScale?: number
  shading?: string
  overlays?: boolean
  seconds: number
  fps: number
  force: boolean
}

export type Plan = FramePlan | SequencePlan
export type Failure = { text: string; envelope: unknown }

export function dimsFor(aspect: string, maxSize?: unknown): Dims | null {
  const sizes = MAX_SIZES[aspect]
  if (!sizes) return null
  let size: number
  if (maxSize === undefined || maxSize === null) {
    // 只给 aspect 时取该比例的最小档；什么都没给时默认 16:9 + 1024
    if (aspect === DEFAULT_ASPECT) return { aspect, maxSize: 1024, width: 1024, height: 576 }
    size = sizes[0]
  } else {
    size = Number(maxSize)
    if (!sizes.includes(size)) return null
  }
  const [aw, ah] = ASPECT_SIZES[aspect]
  return { aspect, maxSize: size, width: size, height: Math.round((size * ah) / aw) }
}

export function invalidParams(message: string, fix: string): Failure {
  return toolError('invalid_params', message, fix) as unknown as Failure
}

function has(v: unknown): boolean {
  return v !== undefined && v !== null && String(v).trim() !== ''
}

/**
 * shading 归一：缺省 → undefined（不发明默认值）；大小写不敏感；
 * 非法值 → 结构化 invalid_params（回显收到的值，不猜近义词）。
 */
export function normalizeShading(value: unknown): Shading | Failure | undefined {
  if (!has(value)) return undefined
  const upper = text(value).trim().toUpperCase()
  for (const allowed of SHADING_VALUES) if (allowed === upper) return allowed
  return invalidParams(
    'shading 不合法：收到 ' + JSON.stringify(value) + '，只接受 ' + SHADING_VALUES.join(' | '),
    SHADING_FIX,
  )
}

/** preset 归一：缺省 undefined；大小写不敏感；非法值结构化 invalid_params（回显原值）。 */
export function normalizePreset(value: unknown): Preset | Failure | undefined {
  if (!has(value)) return undefined
  const lower = text(value).trim().toLowerCase()
  for (const allowed of PRESET_VALUES) if (allowed === lower) return allowed
  return invalidParams(
    'preset 不合法：收到 ' + JSON.stringify(value) + '，只接受 ' + PRESET_VALUES.join(' | '),
    PRESET_FIX,
  )
}

/** preset 自带高对比着色/叠加：与 shading/overlays 同时给会静默覆盖，因此结构化拒绝。 */
function framePreset(args: Record<string, unknown>): Preset | Failure | undefined {
  const preset = normalizePreset(args.preset)
  if (preset === undefined || typeof preset !== 'string') return preset
  if (has(args.shading) || has(args.overlays))
    return invalidParams(
      'preset 不能与 shading/overlays 同时给（preset 自带高对比着色与叠加）',
      '去掉 shading/overlays，或改用 shading 自行配置',
    )
  return preset
}

/**
 * from / look_at 归一化：字符串 "7,-7,5"（含空格、分号、[] () 包裹）与数组都收，
 * 统一转成 [x,y,z] 再发给 /view。
 *
 * 现场 bug（3.2.0-alpha.1 复测）：这里原来把原样字符串塞进 /view，addon 的 _spec 对字符串
 * 迭代字符 → `float(",")` ValueError → HTTP 502 backend_error，模型只看到一句
 * "SEE custom 失败 · view 失败"，完全看不出是自己写法的问题。现在解析前置：坏值回
 * invalid_params 并带上**原串**，好值发数组（presence 也要求数组才画视锥）。
 */
function vec3(value: unknown, field: string): number[] | Failure {
  // 与 addon 的 _vec3 同口径（已抽到 roi.parseVec3，roi.direction 走同一份）：先去掉
  // "[...]" / "(...)" 外壳，再按逗号/空白切三个数字。
  return parseVec3(value, field, VEC_FIX)
}

/** 固定档位解析；失败时给出统一 fix。 */
function dimsOrFailure(aspect: string, maxSize: unknown): Dims | Failure {
  const dims = dimsFor(aspect, maxSize)
  return dims || invalidParams('aspect/max_size 组合不合法', ASPECT_FIX)
}

function rejectCustomOnly(viewpoint: string, args: Record<string, unknown>): Failure | null {
  for (const k of CUSTOM_ONLY) {
    if (!has(args[k])) continue
    return invalidParams(
      'viewpoint=' + viewpoint + ' 不接受 ' + k,
      '要指定机位请用 viewpoint=custom + from/look_at',
    )
  }
  return null
}

function validateSequenceWindow(
  args: Record<string, unknown>,
): { seconds: number; fps: number } | Failure {
  const seconds = args.seconds === undefined ? 2 : Number(args.seconds)
  const fps = args.fps === undefined ? 4 : Number(args.fps)
  if (!(seconds >= 0.2 && seconds <= 20))
    return invalidParams('seconds 超出范围：0.2–20', '按需要缩短采样窗口')
  if (!(fps >= 0.5 && fps <= 8)) return invalidParams('fps 超出范围：0.5–8', '降低采样频率')
  const frames = Math.round(seconds * fps)
  if (!(frames >= 1 && frames <= 32))
    return invalidParams(
      'sequence 帧数超出 1–32（round(seconds*fps)）',
      '调整 seconds/fps，让 round(seconds*fps) 落在 1..32',
    )
  return { seconds, fps }
}

function sequenceRejections(args: Record<string, unknown>): Failure | null {
  if (has(args.full) || has(args.area))
    return invalidParams(
      'sequence 不支持 full/area',
      '整窗口截图只在 mode=frame + viewpoint=viewport 可用',
    )
  if (has(args.preset))
    return invalidParams(
      'sequence 不支持 preset',
      'preset 是单帧无痕检视：请用 mode=frame 分次出图',
    )
  if (has(args.roi))
    return invalidParams(
      'sequence 不支持 roi',
      'roi 是单帧特写取景；要逐帧看细节请把 seconds/fps 降下来分次 mode=frame + roi',
    )
  if (args.diagnostics === true)
    return invalidParams('sequence 不支持 diagnostics', '要逐帧诊断请拆成多次 mode=frame')
  if (has(args.code) || has(args.command))
    return invalidParams(
      'sequence 不执行 code/命令',
      '要边跑脚本边看，用 blender_py 的 see:true，或分两步：blender_py → blender_see mode=sequence',
    )
  if (has(args.camera))
    return invalidParams('sequence 不支持 camera', '见 blender_job(action="submit", kind="render")')
  return null
}

function sequenceView(
  args: Record<string, unknown>,
  viewpoint: 'viewport' | 'custom',
): Failure | null {
  if (viewpoint === 'custom') {
    if (!has(args.from) || !has(args.look_at))
      return invalidParams(
        'custom 视角必须同时给 from 与 look_at',
        '例如 from="4,-4,3" look_at="0,0,1"',
      )
    return null
  }
  return rejectCustomOnly('viewport', args)
}

/** custom 的 from/look_at（存在性由调用方先查；这里只负责解析）。 */
function customVectors(
  args: Record<string, unknown>,
): { from: number[]; lookAt: number[] } | Failure {
  const from = vec3(args.from, 'from')
  if (!Array.isArray(from)) return from
  const lookAt = vec3(args.look_at, 'look_at')
  if (!Array.isArray(lookAt)) return lookAt
  return { from, lookAt }
}

function buildSequence(
  args: Record<string, unknown>,
  viewpoint: 'viewport' | 'custom',
): SequencePlan | Failure {
  const rejected = sequenceRejections(args)
  if (rejected) return rejected
  const window = validateSequenceWindow(args)
  if ('text' in window) return window
  const dims = dimsOrFailure(text(args.aspect).trim() || DEFAULT_ASPECT, args.max_size)
  if ('text' in dims) return dims
  const viewRejected = sequenceView(args, viewpoint)
  if (viewRejected) return viewRejected
  const shading = normalizeShading(args.shading)
  if (shading !== undefined && typeof shading !== 'string') return shading
  const vectors = viewpoint === 'custom' ? customVectors(args) : null
  if (vectors && 'text' in vectors) return vectors
  return {
    kind: 'sequence',
    viewpoint,
    dims,
    from: vectors ? vectors.from : undefined,
    lookAt: vectors ? vectors.lookAt : undefined,
    lens: args.lens === undefined ? undefined : Number(args.lens),
    ortho: args.ortho === undefined ? undefined : !!args.ortho,
    orthoScale: args.ortho_scale === undefined ? undefined : Number(args.ortho_scale),
    shading,
    overlays: args.overlays === undefined ? undefined : !!args.overlays,
    seconds: window.seconds,
    fps: window.fps,
    force: !!args.force,
  }
}

function cameraFrame(args: Record<string, unknown>): FramePlan | Failure {
  if (has(args.from) || has(args.look_at) || has(args.full) || has(args.area))
    return invalidParams(
      'camera 视角不接受 from/look_at/full/area',
      'camera 用当前帧相机；想要固定比例给 aspect（按该比例重算分辨率，不改相机本身）',
    )
  const rejected = rejectCustomOnly('camera', args)
  if (rejected) return rejected
  // shading 也适用于相机视角（worker 侧相机出图走同一套 Workbench 参数）。
  const shading = normalizeShading(args.shading)
  if (shading !== undefined && typeof shading !== 'string') return shading
  const preset = framePreset(args)
  if (preset !== undefined && typeof preset !== 'string') return preset
  // 反馈 6: camera used to reject aspect and always inherited the sensor ratio.
  // With aspect it renders at that ratio (Blender sensor fit, no distortion).
  if (has(args.aspect)) {
    const dims = dimsOrFailure(text(args.aspect).trim(), args.max_size)
    if ('text' in dims) return dims
    const cameraArg = args.camera === true ? '' : text(args.camera).trim()
    return {
      kind: 'frame',
      viewpoint: 'camera',
      camera: cameraArg || undefined,
      dims,
      clipStart: args.clip_start === undefined ? undefined : Number(args.clip_start),
      shading,
      preset,
      force: !!args.force,
    }
  }
  const size = args.max_size === undefined ? 1024 : Number(args.max_size)
  if (!CAMERA_MAX_SIZES.includes(size))
    return invalidParams(
      'max_size 只接受 544 / 768 / 1024 / 1280',
      'camera 按渲染比例缩放；改 max_size 控制长边，或给 aspect 固定比例',
    )
  const cameraArg = args.camera === true ? '' : text(args.camera).trim()
  return {
    kind: 'frame',
    viewpoint: 'camera',
    camera: cameraArg || undefined,
    clipStart: args.clip_start === undefined ? undefined : Number(args.clip_start),
    shading,
    preset,
    force: !!args.force,
  }
}

function viewportFrame(args: Record<string, unknown>): FramePlan | Failure {
  if (has(args.camera))
    return invalidParams('viewpoint=viewport 不接受 camera', '要跟场景相机请用 viewpoint=camera')
  const rejected = rejectCustomOnly('viewport', args)
  if (rejected) return rejected
  if (has(args.aspect) && args.full === true)
    return invalidParams('full=true 不与 aspect 组合', 'full=true 固定 1024 长边的整窗口截图')
  const preset = framePreset(args)
  if (preset !== undefined && typeof preset !== 'string') return preset
  if (args.full === true && preset)
    return invalidParams(
      'full=true 不支持 preset',
      'preset 需要离屏视口通道；请用非 full 的 frame 出图',
    )
  if (args.full === true)
    return {
      kind: 'frame',
      viewpoint: 'viewport',
      full: true,
      // 反馈 6: full=true with no area = the whole window (one image), not the
      // first area (which used to be the properties panel, 453x1098).
      area: args.area === undefined ? undefined : Number(args.area),
      force: !!args.force,
    }
  if (has(args.aspect)) {
    const dims = dimsOrFailure(text(args.aspect).trim(), args.max_size)
    if ('text' in dims) return dims
    return { kind: 'frame', viewpoint: 'viewport', dims, preset, force: !!args.force }
  }
  const dims = dimsOrFailure(DEFAULT_ASPECT, args.max_size)
  if ('text' in dims) return dims
  return { kind: 'frame', viewpoint: 'viewport', dims, preset, force: !!args.force }
}

function customFrame(args: Record<string, unknown>): FramePlan | Failure {
  if (has(args.full) || has(args.area))
    return invalidParams('custom 不支持 full/area', '整窗口截图只在 viewpoint=viewport + full=true')
  if (has(args.camera))
    return invalidParams('custom 不接受 camera', '要跟场景相机请用 viewpoint=camera')
  // 反馈 6: fit=object|scene|<name> computes from/look_at/ortho_scale from the bbox,
  // so "框住全身" is one call instead of two failed guesses at ortho_scale.
  const fit = has(args.fit)
    ? text(args.fit).trim()
    : has(args.fit_object)
      ? text(args.fit_object).trim()
      : ''
  // #17 PR2：roi 是第三种取景口径 —— 给一块区域，这里换算近景 from/look_at(/lens|ortho_scale)。
  // 它与显式 from/look_at、fit 互斥（roiPlan 给结构化 invalid_params，不静默覆盖）。
  const hasRoi = has(args.roi)
  if (!fit && !hasRoi && (!has(args.from) || !has(args.look_at)))
    return invalidParams(
      'custom 视角必须同时给 from 与 look_at（或用 fit=object|scene|<对象名> 自动取景，或用 roi 局部特写）',
      '例如 from="4,-4,3" look_at="0,0,1"，或 fit=object，或 roi={center:[0,0,1], radius:0.2}',
    )
  const dims = dimsOrFailure(text(args.aspect).trim() || DEFAULT_ASPECT, args.max_size)
  if ('text' in dims) return dims
  const shading = normalizeShading(args.shading)
  if (shading !== undefined && typeof shading !== 'string') return shading
  const preset = framePreset(args)
  if (preset !== undefined && typeof preset !== 'string') return preset
  const framed = roiPlan(args, dims)
  if (framed && 'text' in framed) return framed
  const vectors = fit
    ? { from: [], lookAt: [] }
    : framed
      ? { from: framed.from, lookAt: framed.lookAt }
      : customVectors(args)
  if ('text' in vectors) return vectors
  return {
    kind: 'frame',
    viewpoint: 'custom',
    dims,
    from: vectors.from,
    lookAt: vectors.lookAt,
    lens: framed ? framed.lens : args.lens === undefined ? undefined : Number(args.lens),
    ortho: framed ? framed.ortho : args.ortho === undefined ? undefined : !!args.ortho,
    orthoScale: framed
      ? framed.orthoScale
      : args.ortho_scale === undefined
        ? undefined
        : Number(args.ortho_scale),
    fit: fit || undefined,
    roi: framed ? framed.roi : undefined,
    clipStart: args.clip_start === undefined ? framed?.clipStart : Number(args.clip_start),
    shading,
    overlays: args.overlays === undefined ? undefined : !!args.overlays,
    diagnostics: args.diagnostics === undefined ? undefined : !!args.diagnostics,
    preset,
    force: !!args.force,
  }
}

function framePlan(args: Record<string, unknown>, viewpoint: string): FramePlan | Failure {
  if (has(args.seconds) || has(args.fps))
    return invalidParams('frame 不接受 seconds/fps', '要序列帧请用 mode=sequence')
  if (has(args.command))
    return invalidParams(
      'blender_see 不执行命令',
      '只读命令请用 blender_inspect；执行写命令用 blender_py',
    )
  if (viewpoint === 'camera') return cameraFrame(args)
  if (viewpoint === 'viewport') return viewportFrame(args)
  return customFrame(args)
}

export function validate(rawArgs: Record<string, unknown>): Plan | Failure {
  const args = mergeNestedArgs(rawArgs, 'framing', 'sequence')
  if (has(args.view_size))
    return invalidParams(
      'view_size 已删除：blender_see 用 aspect + max_size 固定档位',
      '给 aspect=1:1|4:3|16:9 与 max_size（1:1: 544/768/1024/1280；4:3: 640/960/1280；16:9: 1024/1152/1280）',
    )
  const rawView = text(args.viewpoint).trim()
  const mode = text(args.mode).trim() || 'frame'
  // roi 与 from/look_at 一样是"自定义机位"的信号：只给 roi 时不该落到 viewport 再被拒。
  const hasAngles = has(args.from) || has(args.look_at) || has(args.roi)
  if (mode !== 'frame' && mode !== 'sequence')
    return invalidParams(
      'mode 只能是 frame 或 sequence',
      'mode=frame 取单帧，mode=sequence 取序列帧',
    )
  const viewpoint = rawView || (hasAngles ? 'custom' : 'viewport')
  if (viewpoint !== 'viewport' && viewpoint !== 'custom' && viewpoint !== 'camera')
    return invalidParams(
      'viewpoint 只能是 viewport / camera / custom',
      'viewport=当前 GUI 视口；camera=当前帧相机；custom=from+look_at',
    )
  if (mode === 'sequence') {
    if (viewpoint !== 'viewport' && viewpoint !== 'custom')
      return invalidParams(
        'sequence 只支持 viewpoint=viewport 或 custom',
        '相机动画请用 blender_job(action="submit", kind="render", render={camera:..., frames:[start,end]})；sequence 必须显式给 viewpoint',
      )
    return buildSequence(args, viewpoint as 'viewport' | 'custom')
  }
  // roi 只属于 custom：viewport/camera 收到它就结构化拒绝，而不是静默丢掉（也不会改变这两个视角的语义）。
  const roiRejected = roiOutsideCustom(viewpoint, args.roi)
  if (roiRejected) return roiRejected as unknown as Failure
  return framePlan(args, viewpoint)
}
