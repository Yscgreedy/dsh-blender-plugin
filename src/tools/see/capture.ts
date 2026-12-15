/**
 * blender_see 的采集实现：camera / full / viewport|custom 三条通道。
 *
 * 只碰 /view 与 /frame.png，不执行脚本、不改场景；去重键交给 frame-cache。
 */
import { BACKEND_HINT } from '../../constants.js'
import { asRecord, text } from '../../contracts/dynamic.js'
import type { HostContext } from '../../host/context.js'
import { fetchFrame, fetchView } from '../../host/http.js'
import { dedupeNote, frameDedupe } from '../../utils/frame-cache.js'
import { assess, budgetFromMeta, budgetPayload } from '../../utils/image-budget.js'
import { toAttachment } from '../../utils/image.js'
import { toolError } from '../errors.js'
import { frameKey } from '../shared/frame-key.js'
import { publishView } from '../shared/session.js'
import {
  appendEmptyFrameWarning,
  appendPresetWarning,
  appendResolutionWarning,
  formatViewText,
  pngSize,
  type ViewLike,
} from './presenter.js'
import { roiResolutionWarning, sceneResolutionWarning } from './roi.js'
import type { FramePlan } from './validate.js'

const DEFAULT_WIDTH = 1024
const DEFAULT_HEIGHT = 576

export function failureFromView(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function attach(
  ctx: HostContext,
  png: Uint8Array,
  name: string,
): Promise<{ ref: unknown } | null> {
  const img = await toAttachment(ctx, png, name)
  return img.ref ? { ref: img.ref } : null
}

/** 回执里的实际画幅：优先后端 meta，缺失时退回请求尺寸。 */
function metaDims(mt: Record<string, unknown>, fallback: { width: number; height: number }) {
  return {
    width: Number(mt.width) || fallback.width,
    height: Number(mt.height) || fallback.height,
  }
}

/** 预设失败（后端已给 preset_warning 就直接用；否则从 preset 报告兜底生成）。 */
function presetFailure(mt: Record<string, unknown>): Record<string, unknown> | null {
  const warned = asRecord(mt.preset_warning)
  if (Object.keys(warned).length) return warned
  const preset = asRecord(mt.preset)
  if (!Object.keys(preset).length || preset.ok === true) return null
  const restored = asRecord(preset.restored)
  const applyErrors = Array.isArray(preset.apply_errors) ? preset.apply_errors : []
  const restoreErrors = Array.isArray(preset.restore_errors) ? preset.restore_errors : []
  const mismatches = Array.isArray(restored.mismatches) ? restored.mismatches : []
  const applyFailed = applyErrors.length > 0
  const first = (applyFailed ? applyErrors[0] : mismatches[0]) as
    Record<string, unknown> | undefined
  const attr = text(first?.attr) || 'state'
  return {
    code: applyFailed ? 'preset_apply_failed' : 'preset_restore_failed',
    preset: text(preset.name),
    why: (applyFailed ? '检视预设未能完全应用：' : '视口/场景状态还原回读不一致：') + attr,
    hint: '检查 shading/overlay 状态后重试；不要沿用这次的状态',
    mismatches,
    apply_errors: applyErrors,
    restore_errors: restoreErrors,
  }
}

/** 把 preset 报告/告警挂到回执顶层，并返回需要写进文本的告警。 */
function attachPreset(out: Record<string, unknown>, mt: Record<string, unknown>) {
  const preset = asRecord(mt.preset)
  if (Object.keys(preset).length) out.preset = preset
  const warning = presetFailure(mt)
  if (warning) out.preset_warning = warning
  return warning
}

/** 显式 roi 走 roi 细节；否则用 px_per_mm + 可见目标（fit 优先，scene_bbox 兜底）通用估算。 */
function resolutionOf(
  roi: unknown,
  mt: Record<string, unknown>,
  dims: { width: number; height: number },
) {
  return roi
    ? roiResolutionWarning(roi as Parameters<typeof roiResolutionWarning>[0], mt.px_per_mm, dims)
    : sceneResolutionWarning(mt, mt.px_per_mm, dims)
}

/** 相机视角：当前帧 evaluated 相机；PANO 明确指向 blender_job。 */
export async function captureCamera(
  ctx: HostContext,
  port: number,
  plan: FramePlan,
  maxSize: unknown,
  sessionId?: string,
): Promise<unknown> {
  let fv
  try {
    const dims = plan.dims
    fv = await fetchView(port, {
      mode: 'camera',
      camera: plan.camera || '',
      max_size: Number(maxSize) || DEFAULT_WIDTH,
      ...(dims
        ? {
            width: dims.width,
            height: dims.height,
            aspect: dims.aspect,
            resize: true,
          }
        : {}),
      ...(plan.clipStart === undefined ? {} : { clip_start: plan.clipStart }),
      ...(plan.shading === undefined ? {} : { shading: plan.shading }),
      ...(plan.preset === undefined ? {} : { preset: plan.preset }),
    })
  } catch (e: unknown) {
    const msg = failureFromView(e)
    // 与 worker 同码：缺相机不是 PANO/unsupported，不能指去最终渲染。
    if (/see_camera_missing|没有活动相机|没有名为|scene\.camera 为空/i.test(msg))
      return toolError(
        'see_camera_missing',
        'SEE camera 失败 · ' + text(msg),
        '建一台相机（设 scene.camera 或指定 camera=<相机名>），或改用 viewpoint=viewport / viewpoint=custom',
      )
    if (/unsupported|pano|panorama/i.test(msg))
      return toolError(
        'unsupported',
        '相机视角不支持：' + text(msg),
        'PANO 相机请用 blender_job(action="submit", kind="render") 走最终渲染',
      )
    return toolError('backend_error', 'SEE camera 失败 · ' + text(msg), BACKEND_HINT)
  }
  const mt = asRecord(fv.meta)
  const width = Number(mt.width) || 0
  const height = Number(mt.height) || 0
  const dedupe = frameDedupe(frameKey('see', 'camera'), fv.hash, plan.force)
  const dims = { width, height }
  let t = formatViewText('camera', dims, fv as unknown as ViewLike, {})
  if (dedupe.dup) t += dedupeNote(dedupe.repeats)
  const resolution = resolutionOf(undefined, mt, dims)
  if (resolution) t = appendResolutionWarning(t, resolution)
  const out: Record<string, unknown> = { text: appendEmptyFrameWarning(t, mt.warning) }
  const presetWarn = attachPreset(out, mt)
  if (presetWarn) out.text = appendPresetWarning(text(out.text), presetWarn)
  if (resolution) out.resolution_warning = resolution
  // 结构化预算块（文本行之外）：让调用方/编排层能直接判"这张图还能不能读细节"。
  const budget = budgetPayload(assess(width, height, budgetFromMeta(mt)))
  if (budget) out.budget = budget
  if (!dedupe.dup) {
    const img = await attach(ctx, fv.png, 'see-camera-' + String(Date.now()) + '.png')
    if (img) out.image = img.ref
  }
  if (sessionId)
    await publishView(port, sessionId, {
      viewpoint: 'camera',
      viewMatrix: mt.view_matrix,
      camera: text(mt.camera) || plan.camera || '',
      frame: mt.frame,
    })
  return out
}

/** 整窗口截图（仅 frame + viewport + full=true，固定 1024 长边）。 */
export async function captureFull(
  ctx: HostContext,
  port: number,
  plan: FramePlan,
  sessionId?: string,
): Promise<unknown> {
  // -1 = whole window (bpy.ops.screen.screenshot); >=0 = one area (screenshot_area).
  const area = plan.area === undefined ? -1 : Number(plan.area)
  let fr
  try {
    fr = await fetchFrame(port, DEFAULT_WIDTH, true, area)
  } catch (e: unknown) {
    return toolError('backend_error', 'SEE full 失败 · ' + text(failureFromView(e)), BACKEND_HINT)
  }
  const [width, height] = pngSize(fr.png)
  const dedupe = frameDedupe(frameKey('see', 'full', area), fr.hash, plan.force)
  let t =
    'SEE full(' +
    (area < 0 ? 'window' : 'area ' + String(area)) +
    ') · ' +
    String(width) +
    'x' +
    String(height) +
    ' · ' +
    String(fr.ms) +
    'ms · ' +
    String(fr.png.length) +
    'B · hash ' +
    String(fr.hash)
  if (dedupe.dup) t += dedupeNote(dedupe.repeats)
  const out: Record<string, unknown> = { text: t }
  // full 走 /frame.png（没有 meta 头）：预算用默认档，尺寸取 PNG 头里的真实值。
  const fullBudget = budgetPayload(assess(width, height, budgetFromMeta(null)))
  if (fullBudget) out.budget = fullBudget
  if (!dedupe.dup) {
    const img = await attach(ctx, fr.png, 'see-full-' + String(Date.now()) + '.png')
    if (img) out.image = img.ref
  }
  if (sessionId) await publishView(port, sessionId, { viewpoint: 'viewport', followUser: true })
  return out
}

function viewSpec(plan: FramePlan): Record<string, unknown> {
  const dims = plan.dims || {
    aspect: '16:9',
    maxSize: DEFAULT_WIDTH,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
  }
  if (plan.viewpoint === 'custom')
    return {
      mode: 'viewport',
      from: plan.from,
      look_at: plan.lookAt,
      lens: plan.lens,
      ortho: plan.ortho,
      ortho_scale: plan.orthoScale,
      width: dims.width,
      height: dims.height,
      clip_start: plan.clipStart,
      fit: plan.fit,
      shading: plan.shading,
      overlays: plan.overlays,
      diagnostics: plan.diagnostics,
      preset: plan.preset,
    }
  return {
    mode: 'current',
    width: dims.width,
    height: dims.height,
    clip_start: plan.clipStart,
    preset: plan.preset,
  }
}

async function publishPlanView(port: number, sessionId: string, plan: FramePlan): Promise<void> {
  if (plan.viewpoint === 'custom')
    await publishView(port, sessionId, {
      viewpoint: 'custom',
      from: plan.from,
      lookAt: plan.lookAt,
      lens: plan.lens,
      ortho: plan.ortho,
      orthoScale: plan.orthoScale,
    })
  else await publishView(port, sessionId, { viewpoint: 'viewport', followUser: true })
}

/** viewport（离屏当前视口）或 custom（离屏固定机位）。 */
export async function captureView(
  ctx: HostContext,
  port: number,
  plan: FramePlan,
  sessionId?: string,
): Promise<unknown> {
  const spec = viewSpec(plan)
  let fv
  try {
    fv = await fetchView(port, spec)
  } catch (e: unknown) {
    return toolError(
      'backend_error',
      'SEE ' + plan.viewpoint + ' 失败 · ' + text(failureFromView(e)),
      BACKEND_HINT,
    )
  }
  const dims = plan.dims || {
    aspect: '16:9',
    maxSize: DEFAULT_WIDTH,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
  }
  // 去重键与 blender_py 的 see 同源：通道 + 调用方 + 参数（shared/frame-key.ts）。
  const key =
    plan.viewpoint === 'custom'
      ? frameKey('see', 'custom', JSON.stringify(spec))
      : frameKey('see', 'current', dims.width + 'x' + dims.height)
  const dedupe = frameDedupe(key, fv.hash, plan.force)
  const mt = asRecord(fv.meta)
  let t = formatViewText(plan.viewpoint, dims, fv as unknown as ViewLike, spec)
  if (dedupe.dup) t += dedupeNote(dedupe.repeats)
  t = appendEmptyFrameWarning(t, mt.warning)
  // #17 PR2/3：显式 roi 按 roi 最窄档；没给 roi 时按 px_per_mm + 可见目标（fit/scene_bbox）
  // 通用估算。低于 8 px 给结构化告警 + 可直接喂回的 roi；没有标定/尺寸时不写（不编数字）。
  const resolution = resolutionOf(plan.roi, mt, metaDims(mt, dims))
  if (resolution) t = appendResolutionWarning(t, resolution)
  const out: Record<string, unknown> = { text: t }
  const presetWarn = attachPreset(out, mt)
  if (presetWarn) out.text = appendPresetWarning(text(out.text), presetWarn)
  const budget = budgetPayload(assess(dims.width, dims.height, budgetFromMeta(mt)))
  if (budget) out.budget = budget
  if (resolution) out.resolution_warning = resolution
  if (!dedupe.dup) {
    const img = await attach(
      ctx,
      fv.png,
      'see-' + plan.viewpoint + '-' + String(Date.now()) + '.png',
    )
    if (img) out.image = img.ref
  }
  if (sessionId) await publishPlanView(port, sessionId, plan)
  return out
}
