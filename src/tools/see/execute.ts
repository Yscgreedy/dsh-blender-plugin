/**
 * blender_see：GUI 视点捕获（frame 单帧 / sequence 序列帧）。
 *
 * 规则来自 tool-surface spec：viewport / camera / custom 三视角，固定档位
 * 1:1、4:3、16:9；camera 只 frame；sequence 只 viewport/custom 且不执行 code、
 * 不改场景、失败不回落 worker。headless 渲染归 blender_job(kind=render)。
 */
import { BACKEND_HINT } from '../../constants.js'
import { asRecord, text } from '../../contracts/dynamic.js'
import type { HostContext } from '../../host/context.js'
import { ensureBackend } from '../../host/backend/index.js'
import { toolError } from '../errors.js'
import { sessionIdOf } from '../shared/session.js'
import { executeWorker } from '../shared/worker.js'
import { mergeNestedArgs } from '../spec.js'
import { captureCamera, captureFull, captureView } from './capture.js'
import { executeSequence } from './sequence.js'
import { parseRoi, roiPlan, roiResolutionWarning, sceneResolutionWarning } from './roi.js'
import { appendPresetWarning, appendResolutionWarning } from './presenter.js'
import {
  dimsFor,
  invalidParams,
  normalizePreset,
  normalizeShading,
  validate,
  type Failure,
  type FramePlan,
  type SequencePlan,
} from './validate.js'

function sequenceOptions(plan: SequencePlan): Parameters<typeof executeSequence>[2] {
  return {
    viewpoint: plan.viewpoint,
    from: plan.from,
    lookAt: plan.lookAt,
    lens: plan.lens,
    ortho: plan.ortho,
    orthoScale: plan.orthoScale,
    shading: plan.shading,
    overlays: plan.overlays,
    width: plan.dims.width,
    height: plan.dims.height,
    seconds: plan.seconds,
    fps: plan.fps,
    force: plan.force,
  }
}

async function captureFrame(
  ctx: HostContext,
  port: number,
  plan: FramePlan,
  args: Record<string, unknown>,
  sessionId?: string,
): Promise<unknown> {
  if (plan.viewpoint === 'camera') return captureCamera(ctx, port, plan, args.max_size, sessionId)
  if (plan.full) return captureFull(ctx, port, plan, sessionId)
  return captureView(ctx, port, plan, sessionId)
}

const WORKER_SPEC_KEYS = [
  'from',
  'look_at',
  'lens',
  'ortho',
  'ortho_scale',
  'fit_margin',
  'shading',
  'seconds',
  'fps',
  'frames',
  'viewpoint',
  'camera',
  'preset',
] as const

const WORKER_VIEWPOINTS = ['viewport', 'custom', 'camera'] as const
type WorkerViewpoint = (typeof WORKER_VIEWPOINTS)[number]

function isWorkerViewpoint(value: string): value is WorkerViewpoint {
  return (WORKER_VIEWPOINTS as readonly string[]).includes(value)
}

/** 参数是否存在（undefined/null/空白都按没给处理，和 validate.ts 的 has 同口径）。 */
function given(value: unknown): boolean {
  return value !== undefined && value !== null && String(value).trim() !== ''
}

/** camera 视角规格：worker 侧的 route + 相机名（空串 = 用 sc.camera）。 */
interface WorkerViewRoute {
  viewpoint: WorkerViewpoint
  camera: string
}

function workerViewRoute(args: Record<string, unknown>, mode: string): WorkerViewRoute | Failure {
  const raw = text(args.viewpoint).trim().toLowerCase()
  // roi 与 from/look_at 一样是"自定义机位"的信号（#17 PR2）：只给 roi 时不该落到 viewport 再被拒。
  const hasVectors = given(args.from) || given(args.look_at) || given(args.roi)
  const viewpoint = raw || (hasVectors ? 'custom' : 'viewport')
  if (!isWorkerViewpoint(viewpoint))
    return invalidParams(
      'viewpoint 只能是 viewport / camera / custom，收到 ' + JSON.stringify(args.viewpoint ?? null),
      'viewport=无头临时机位；camera=场景相机；custom=from+look_at',
    )
  if (viewpoint === 'camera' && mode === 'sequence')
    return invalidParams(
      'sequence 只支持 viewpoint=viewport 或 custom',
      '相机动画请用 blender_job(action="submit", kind="render", render={camera:..., frames:[start,end]})',
    )
  // camera= 落在非 camera 视角上：旧行为是静默丢弃 → 出一张广角图，谁都不知道参数没生效。
  if (viewpoint !== 'camera' && given(args.camera))
    return invalidParams(
      'viewpoint=' + viewpoint + ' 不接受 camera',
      '要跟场景相机请用 viewpoint=camera',
    )
  if (
    viewpoint === 'camera' &&
    (given(args.from) || given(args.look_at) || args.full === true || given(args.area))
  )
    return invalidParams(
      'camera 视角不接受 from/look_at/full/area',
      'camera 用场景相机（sc.camera 或 camera=<相机名>）；固定比例用 aspect',
    )
  if (viewpoint !== 'camera') return { viewpoint, camera: '' }
  return {
    viewpoint,
    camera: args.camera === true ? '' : text(args.camera).trim(),
  }
}

export interface WorkerSeeRequest {
  op: 'see' | 'watch'
  spec: Record<string, unknown>
}

/**
 * worker 侧的 see/watch 请求：spec 就是 worker 的合同。
 *
 * 现场 bug（Case 05）：executeWorkerSee 完全不看 viewpoint，viewpoint=camera 只在
 * GUI 侧 captureFrame 分流，于是 target=worker 的"相机视角"静默退回临时广角机位；
 * shading 也原样透传（小写 material 在 worker 里判不中 → Workbench SINGLE 灰模）。
 * 现在这里按 viewpoint 分流、shading 归一到文档大写枚举，非法值直接 invalid_params。
 */
export function workerSeeRequest(rawArgs: Record<string, unknown>): WorkerSeeRequest | Failure {
  const args = mergeNestedArgs(rawArgs, 'framing', 'sequence')
  const mode = text(args.mode).trim() || 'frame'
  const route = workerViewRoute(args, mode)
  if ('envelope' in route) return route
  if (mode === 'sequence' && given(args.preset))
    return invalidParams(
      'sequence 不支持 preset',
      'preset 是单帧无痕检视：请用 mode=frame 分次出图',
    )
  const shading = normalizeShading(args.shading)
  if (shading !== undefined && typeof shading !== 'string') return shading
  const preset = normalizePreset(args.preset)
  if (preset !== undefined && typeof preset !== 'string') return preset
  if (preset && (given(args.shading) || given(args.overlays)))
    return invalidParams(
      'preset 不能与 shading/overlays 同时给（preset 自带高对比着色与叠加）',
      '去掉 shading/overlays，或改用 shading 自行配置',
    )
  const spec = { ...asRecord(args.spec) }
  for (const key of WORKER_SPEC_KEYS) {
    if (args[key] !== undefined && args[key] !== null) spec[key] = args[key]
  }
  const fitVal = args.fit ?? args.fit_object
  if (fitVal !== undefined && fitVal !== null) spec.fit = fitVal
  // #17 PR2：worker 通道也认 roi —— 在这里换算成 worker 已经认识的 from/look_at(/lens|ortho_scale)，
  // 不让 roi 在 worker 侧静默失效（PR1 的教训：参数收下了、效果没生效、回执也不说）。
  const dims = dimsFor(text(args.aspect).trim() || '16:9', args.max_size)
  const framed = roiPlan(
    args,
    { width: dims ? dims.width : 1024, height: dims ? dims.height : 576 },
    route.viewpoint,
  )
  if (framed && 'text' in framed) return framed
  if (framed) {
    spec.from = framed.from
    spec.look_at = framed.lookAt
    delete spec.fit
    if (framed.ortho) {
      spec.ortho = true
      spec.ortho_scale = framed.orthoScale
    } else {
      spec.ortho = false
      spec.lens = framed.lens
    }
    if (framed.clipStart !== undefined && spec.clip_start === undefined)
      spec.clip_start = framed.clipStart
  }
  // 归一值覆盖透传值：worker 只认小写 viewpoint 与大写 shading 枚举。
  spec.viewpoint = route.viewpoint
  if (route.viewpoint === 'camera') spec.camera = route.camera
  else delete spec.camera
  if (shading !== undefined) spec.shading = shading
  if (preset) spec.preset = preset
  if (spec.width === undefined) spec.width = Number(args.max_size) || 560
  return { op: mode === 'sequence' ? 'watch' : 'see', spec }
}

/** worker see 的通用分辨率告警：与 GUI 同口径（显式 roi 按 roi，否则按 fit/scene_bbox + px_per_mm）。 */
function workerResolution(out: Record<string, unknown>, args: Record<string, unknown>) {
  const merged = mergeNestedArgs(args, 'framing', 'sequence')
  const dims = { width: Number(out.width) || 0, height: Number(out.height) || 0 }
  const roi = parseRoi(merged.roi)
  if (roi && !('text' in roi)) return roiResolutionWarning(roi.box, out.px_per_mm, dims)
  if (roi === undefined) return sceneResolutionWarning(out, out.px_per_mm, dims)
  return null
}

/** 把 worker 返回的预设失败/分辨率告警写进文本与顶层字段（失败必须可见）。 */
function decorateWorkerSee(
  out: Record<string, unknown>,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!('image' in out || 'px_per_mm' in out || 'preset' in out)) return out
  const preset = asRecord(out.preset)
  const rawWarn = asRecord(out.warning)
  const presetWarn =
    Object.keys(preset).length && preset.ok === false
      ? Object.keys(rawWarn).length
        ? rawWarn
        : {
            code: 'preset_restore_failed',
            why: 'worker 检视预设还原回读不一致',
            hint: '检查 worker 场景 display.shading 后重试',
          }
      : null
  if (presetWarn) out.preset_warning = presetWarn
  const resolution = workerResolution(out, args)
  let t = text(out.text)
  if (resolution) t = appendResolutionWarning(t, resolution)
  if (presetWarn) t = appendPresetWarning(t, presetWarn)
  if (out.verdict === 'degraded' && !t.includes('degraded')) t += ' · degraded'
  out.text = t
  if (resolution) out.resolution_warning = resolution
  return out
}

/** worker 的缺相机回执码：/worker 信封只透已知码，所以按 worker 自己写在 error 里的前缀识别。 */
const SEE_CAMERA_MISSING = 'see_camera_missing'

/**
 * 缺相机必须是结构化错误（不是广角图，也不是一句 worker_error）。
 *
 * worker 返回 {ok:false, code:"see_camera_missing"} 时，/worker 路由的信封只认
 * blender_exe_missing / worker_file_* 这些码，客户端会拿到 worker_error。这里按
 * worker 写在 error 里的稳定前缀把它提升回 see_camera_missing，让调用方可以分支。
 */
function cameraMissingFailure(out: unknown): Failure | null {
  const envelope = asRecord(asRecord(out).envelope)
  const error = asRecord(envelope.error)
  if (text(error.code) !== 'worker_error') return null
  const message = text(error.message)
  const at = message.indexOf(SEE_CAMERA_MISSING)
  if (at < 0) return null
  return toolError(
    SEE_CAMERA_MISSING,
    message.slice(at),
    '场景里建一台相机（或先在 worker 里跑 bpy.ops.object.camera_add），或改用 viewpoint=viewport / viewpoint=custom',
  )
}

export async function executeWorkerSee(
  ctx: unknown,
  port: number,
  args: Record<string, unknown>,
  session: string,
  exec?: unknown,
): Promise<unknown> {
  if (!(await ensureBackend(port))) {
    return toolError(
      'gateway_unreachable',
      'Gateway 不可用（127.0.0.1:' + String(port) + '）',
      BACKEND_HINT,
    )
  }
  const request = workerSeeRequest(args)
  if ('envelope' in request) return request
  const out = asRecord(
    await executeWorker(ctx, port, { op: request.op, session, spec: request.spec }, exec),
  )
  const fail = cameraMissingFailure(out)
  if (fail) return fail
  return decorateWorkerSee(out, args)
}

export async function executeSee(
  ctx: HostContext,
  port: number,
  args: Record<string, unknown>,
  session: Record<string, unknown>,
): Promise<unknown> {
  if (!(await ensureBackend(port)))
    return toolError(
      'gateway_unreachable',
      'Gateway 不可用（127.0.0.1:' + String(port) + '）',
      BACKEND_HINT,
    )
  const plan = validate(args)
  if ('text' in plan && 'envelope' in plan) return plan
  if (plan.kind === 'sequence')
    return executeSequence(ctx, port, sequenceOptions(plan as SequencePlan))
  return captureFrame(ctx, port, plan as FramePlan, args, sessionIdOf(session))
}
