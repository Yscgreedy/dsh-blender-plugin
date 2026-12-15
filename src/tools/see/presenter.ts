/** blender_see 的呈现层：视角/相机/序列帧文本与空帧告警。 */
import { asRecord, text } from '../../contracts/dynamic.js'
import {
  assess,
  budgetFromMeta,
  formatBudgetLine,
  suggestBudget,
} from '../../utils/image-budget.js'

const LF = String.fromCharCode(10)

/** Read PNG width/height from IHDR (the only fields see needs). */
export function pngSize(png: Uint8Array): [number, number] {
  if (!png || png.length < 24 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47)
    return [0, 0]
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return [dv.getUint32(16), dv.getUint32(20)]
}

export interface ViewLike {
  png: Uint8Array
  ms: unknown
  hash: string
  meta: Record<string, unknown> | null
}

export function formatViewText(
  label: string,
  dims: { width: number; height: number },
  fv: ViewLike,
  _spec: Record<string, unknown>,
): string {
  const mt = asRecord(fv.meta)
  const extras: string[] = []
  if (label === 'camera') {
    if (mt.camera) extras.push('camera=' + text(mt.camera))
    if (mt.frame !== undefined && mt.frame !== null) extras.push('frame=' + text(mt.frame))
    if (mt.preview_only) extras.push('preview_only')
    if (mt.dof_ignored) extras.push('dof_ignored')
    if (mt.motion_blur_ignored) extras.push('motion_blur_ignored')
  }
  if (mt.fallback_from) extras.push('fallback=' + text(mt.fallback_from))
  const preset = asRecord(mt.preset)
  if (Object.keys(preset).length) {
    const restored = asRecord(preset.restored)
    const ok = preset.ok === true || restored.ok === true
    extras.push('preset=' + (text(preset.name) || '?') + ' · restore=' + (ok ? 'ok' : 'FAILED'))
  }
  // #14：降级帧不是 fail，但也不是 pass —— 让模型一眼看出这一帧不是原路径出的。
  if (mt.verdict === 'degraded') extras.push('degraded')
  // 机位反解没成（current/camera 兜底）时必须可见：那意味着机位可能不是用户以为的那个。
  if (
    mt.framing_inverse !== undefined &&
    mt.framing_inverse !== null &&
    mt.framing_inverse !== 'ok'
  )
    extras.push('framing=' + text(mt.framing_inverse))
  const cov =
    mt.coverage_estimate === undefined || mt.coverage_estimate === null
      ? ''
      : ' · 覆盖 ' + (Number(mt.coverage_estimate) * 100).toFixed(2) + '%'
  // 反馈 6: px_per_mm is the calibration that makes "can I see 0.2 mm" answerable.
  const ppm = mt.px_per_mm === undefined || mt.px_per_mm === null ? '' : Number(mt.px_per_mm)
  const calib =
    ppm === ''
      ? ''
      : ' · ' +
        ppm.toFixed(3) +
        ' px/mm' +
        (mt.visible_threshold_mm
          ? ' · 可见阈值≈' + Number(mt.visible_threshold_mm).toFixed(3) + ' mm'
          : '') +
        (mt.clip_start !== undefined ? ' · clip_start=' + String(mt.clip_start) : '')
  // 预算行：这张图会不会被供应商二次缩放。回执必须自带这个判据，否则"细节看不清"会被
  // 误判成模型能力问题；超预算时再补一句建议档位（不夹取调用方给的档位，只报不改）。
  const budget = budgetFromMeta(mt)
  const assessment = assess(dims.width, dims.height, budget)
  const budgetLine = formatBudgetLine(assessment)
  const budgetFix = assessment.fits ? '' : suggestBudget(budget, dims.width, dims.height)
  return (
    'SEE ' +
    label +
    ' · ' +
    String(dims.width) +
    'x' +
    String(dims.height) +
    ' · ' +
    String(fv.ms) +
    'ms · ' +
    String(fv.png.length) +
    'B · hash ' +
    String(fv.hash) +
    (extras.length ? ' · ' + extras.join(' · ') : '') +
    cov +
    calib +
    (label === 'camera'
      ? ' · 当前帧求值，未改 scene.camera / 帧 / 选择 / 用户视口'
      : ' · 场景与用户视口均未改动') +
    (budgetLine ? LF + budgetLine : '') +
    (budgetFix ? LF + budgetFix : '')
  )
}

export function appendEmptyFrameWarning(t: string, raw: unknown): string {
  const warning = asRecord(raw)
  if (warning.code === 'frame_clipped_by_near_plane') {
    return (
      t +
      LF +
      '⚠ frame_clipped_by_near_plane：' +
      text(warning.why) +
      LF +
      '  clip_start=' +
      text(warning.clip_start) +
      ' · camera_distance=' +
      text(warning.camera_distance) +
      LF +
      '  ' +
      text(warning.hint)
    )
  }
  if (warning.code !== 'frame_looks_empty') return t
  const sceneBbox = asRecord(warning.scene_bbox)
  const suggest = asRecord(warning.suggest)
  return (
    t +
    LF +
    '⚠ frame_looks_empty：' +
    text(warning.why || '画面里几乎只剩底色') +
    (warning.scene_bbox
      ? LF +
        '  场景 bbox：center=' +
        JSON.stringify(sceneBbox.center) +
        ' span=' +
        text(sceneBbox.span) +
        ' objects=' +
        text(sceneBbox.objects)
      : '') +
    (warning.suggest
      ? LF +
        '  建议照这组再出一次：from=' +
        JSON.stringify(suggest.from) +
        ' look_at=' +
        JSON.stringify(suggest.look_at)
      : LF + '  ' + text(warning.hint))
  )
}

/**
 * #17 PR2：细节像素不足的告警行。
 *
 * 为什么不只放进结构化字段：模型读回执时先看文本，文本里没有这句就会把"细节看不清"当成
 * 自己的观察力问题，然后继续加大 max_size 白烧预算 —— 真正的解法是收窄 roi。
 */
export function appendResolutionWarning(t: string, raw: unknown): string {
  const warning = asRecord(raw)
  const code = text(warning.code)
  if (code !== 'roi_below_resolution' && code !== 'scene_below_resolution') return t
  const suggest = asRecord(warning.suggest)
  const roi = asRecord(suggest.roi)
  return (
    t +
    LF +
    '⚠ resolution_warning：' +
    text(warning.why) +
    LF +
    '  标定 ' +
    text(warning.px_per_mm) +
    ' px/mm · 细节 ' +
    text(warning.detail_mm) +
    ' mm · 阈值 ' +
    text(warning.threshold_px) +
    ' px · 估算 ' +
    text(warning.estimated_px) +
    ' px' +
    LF +
    '  建议照这组再出一次：roi=' +
    JSON.stringify(roi) +
    '（该细节约 ' +
    text(suggest.estimated_px) +
    ' px）'
  )
}

/** #17 PR3：检视预设应用/还原失败的告警行（失败必须可见，不静默）。 */
export function appendPresetWarning(t: string, raw: unknown): string {
  const warning = asRecord(raw)
  const code = text(warning.code)
  if (!code.startsWith('preset_')) return t
  return (
    t +
    LF +
    '⚠ ' +
    code +
    '：' +
    text(warning.why) +
    (text(warning.hint) ? LF + '  ' + text(warning.hint) : '')
  )
}

export function formatSequenceText(
  label: string,
  seconds: number,
  fps: number,
  shots: Array<{ t: number; ms: number; hash: string }>,
  distinct: number,
): string {
  const avg = shots.length
    ? Math.round(shots.reduce((n, s) => n + Number(s.ms || 0), 0) / shots.length)
    : 0
  const parts = [
    'SEE sequence(' +
      label +
      ') · ' +
      String(seconds) +
      's @' +
      String(fps) +
      'fps → ' +
      String(shots.length) +
      ' 帧 · 平均 ' +
      String(avg) +
      'ms/帧 · 不同画面 ' +
      String(distinct) +
      '/' +
      String(shots.length) +
      (distinct <= 1 ? ' · static=true' : ''),
  ]
  const timeline = shots.map((s, i) => String(i) + '@' + String(s.t) + 'ms:' + s.hash).join(' ')
  if (timeline) parts.push('timeline ' + timeline)
  return parts.join(LF)
}
