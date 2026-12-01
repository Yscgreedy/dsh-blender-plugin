/**
 * blender_see(mode=sequence)：在固定离屏视角上采样若干帧。
 *
 * 只做"采集"：不执行 caller 的 code、不改场景、不回落无头 worker。
 * 生成/分析归 blender_run / blender_op。
 */
import { text } from '../../contracts/dynamic.js'
import type { HostContext } from '../../host/context.js'
import { fetchView } from '../../host/http.js'
import { toAttachment } from '../../utils/image.js'
import {
  assess,
  budgetFromMeta,
  budgetPayload,
  formatBudgetLine,
  suggestBudget,
  type ImageBudgetCaps,
} from '../../utils/image-budget.js'
import { toolError } from '../errors.js'
import { formatSequenceText, pngSize } from './presenter.js'

const LF = String.fromCharCode(10)

export interface SequenceOpts {
  viewpoint: 'viewport' | 'custom'
  width: number
  height: number
  seconds: number
  fps: number
  force: boolean
  from?: number[]
  lookAt?: number[]
  lens?: number
  ortho?: boolean
  orthoScale?: number
  shading?: string
  overlays?: boolean
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/**
 * 序列帧的预算行：几张 × 多大，再叠加预算判定。
 *
 * 张数按"真正会附给模型的图"算（去重后 ≤6）—— 供应商的代价是每张图一份，不是每次调用一份，
 * 所以"6 张 × 0.59M" 和 "1 张 × 3.5M" 是两种不同的超支方式，回执要能区分。
 * 尺寸取第一帧 PNG 的 IHDR（/view 可能按预算重算分辨率，别用请求值替它猜）。
 */
function sequenceBudgetLines(
  first: Uint8Array,
  viewable: number,
  opts: SequenceOpts,
  caps: ImageBudgetCaps,
): string {
  const [w0, h0] = pngSize(first)
  const assessment = assess(w0 || opts.width, h0 || opts.height, caps)
  const label =
    String(viewable) + ' 张 × ' + String(assessment.width) + '×' + String(assessment.height)
  const line = formatBudgetLine(assessment, label)
  if (!line) return ''
  const fix = assessment.fits ? '' : suggestBudget(caps, assessment.width, assessment.height)
  return LF + line + (fix ? LF + fix : '')
}

export async function executeSequence(
  ctx: HostContext,
  port: number,
  opts: SequenceOpts,
): Promise<unknown> {
  const total = Math.max(1, Math.min(32, Math.round(opts.seconds * opts.fps)))
  const spec: Record<string, unknown> =
    opts.viewpoint === 'custom'
      ? {
          mode: 'viewport',
          from: opts.from,
          look_at: opts.lookAt,
          lens: opts.lens,
          ortho: opts.ortho,
          ortho_scale: opts.orthoScale,
          width: opts.width,
          height: opts.height,
          shading: opts.shading,
          overlays: opts.overlays,
        }
      : { mode: 'current', width: opts.width, height: opts.height }
  const interval = (opts.seconds * 1000) / total
  const shots: Array<{ t: number; ms: number; hash: string; png: Uint8Array }> = []
  const started = Date.now()
  let lastError = ''
  // 预算取自 /view 头（每帧同一份服务端配置）；一帧都没拿到时保持默认，别让回执少一段。
  let caps: ImageBudgetCaps = budgetFromMeta(null)
  for (let i = 0; i < total; i++) {
    const t0 = Date.now()
    try {
      const fv = await fetchView(port, spec)
      caps = budgetFromMeta(fv.meta)
      shots.push({ t: Date.now() - started, ms: fv.ms, hash: fv.hash, png: fv.png })
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e)
    }
    const spent = Date.now() - t0
    if (i < total - 1) await sleep(interval - spent)
  }
  if (!shots.length)
    return toolError(
      'backend_error',
      'SEE sequence 失败 · 全部帧采集失败 · ' + text(lastError || 'unknown'),
      '先 blender_session action=status 看 Gateway/addon 状态；sequence 只走 GUI，不会降级 headless',
    )
  const seen = new Set<string>()
  const images: string[] = []
  for (const shot of shots) {
    if (seen.has(shot.hash) || images.length >= 6) continue
    seen.add(shot.hash)
    const img = await toAttachment(
      ctx,
      shot.png,
      'see-seq-' + String(Date.now()) + '-' + shot.hash + '.png',
    )
    if (img.ref) images.push(img.ref.attachmentId)
  }
  const distinct = new Set(shots.map((s) => s.hash)).size
  const textOut =
    formatSequenceText(
      opts.viewpoint,
      opts.seconds,
      opts.fps,
      shots.map((s) => ({ t: s.t, ms: s.ms, hash: s.hash })),
      distinct,
    ) + sequenceBudgetLines(shots[0].png, images.length || distinct, opts, caps)
  // 结构化预算块：每帧同一尺寸与同一份上限，所以只报一份（不是逐帧数组）。
  const budget = budgetPayload(assess(opts.width, opts.height, caps))
  return {
    text: textOut,
    images: images.length ? images : undefined,
    ...(budget ? { budget } : {}),
  }
}
