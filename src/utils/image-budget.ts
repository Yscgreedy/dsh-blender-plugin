/**
 * 供应商图像像素预算：宿主侧（回执/文案）的纯计算口径。
 *
 * 权威解析在 runtime/config-image.ts（三段式 + profile 表），这里只做三件事：读后端头里的
 * 预算、判断一张图会不会被供应商二次缩放、把结论写成一行中文。为什么留一份常量镜像而不是
 * import runtime：宿主（src/）与后端（runtime/）分层，runtime/*.ts 还要先 build 进 lib/runtime，
 * 为两个默认值把后端模块拖进宿主不划算；同值由 tests/unit/js/see-budget.test.ts 的 guard 守住。
 *
 * 判定口径与 Python 侧（runtime/py/render/montage_impl/budget.py）逐字一致：
 *   fits  = px <= maxPx && longEdge <= maxEdge
 *   scale = min(1, sqrt(maxPx / px), maxEdge / longEdge)
 * 两处算法必须同口径，否则回执里写的"预计被压多少"和供应商真实行为对不上，比不写还糟。
 */
import { asRecord, text } from '../contracts/dynamic.js'

export interface ImageBudgetCaps {
  maxPixels: number
  maxEdge: number
}

/** runtime/config-image.ts 的 DEFAULT_IMAGE_BUDGET 镜像（deepseek 档）。镜像，guard 测试比对。 */
export const DEFAULT_IMAGE_BUDGET: ImageBudgetCaps = {
  maxPixels: 1_690_000,
  maxEdge: 1300,
}

/** 一张图的预算判定。effectiveLongEdge = 缩放后长边还剩多少像素（模型真正能看到的细节上限）。 */
export interface BudgetAssess {
  width: number
  height: number
  px: number
  maxPx: number
  maxEdge: number
  fits: boolean
  scale: number
  effectiveLongEdge: number
}

/** 固定档位表，与 tools/see/validate.ts 的 MAX_SIZES 同值（guard 测试用 dimsFor 逐档比对）。 */
interface SeeTier {
  aspect: string
  n: number
  d: number
  sizes: readonly number[]
}

const SEE_TIERS: readonly SeeTier[] = [
  { aspect: '1:1', n: 1, d: 1, sizes: [544, 768, 1024, 1280] },
  { aspect: '4:3', n: 4, d: 3, sizes: [640, 960, 1280] },
  { aspect: '16:9', n: 16, d: 9, sizes: [1024, 1152, 1280] },
]

/** 正整数或 null：后端头/HTTP body 里的值可能是数字字符串，也可能干脆是垃圾。 */
function positiveInt(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.trunc(n)
}

function caps(maxPixels: unknown, maxEdge: unknown): ImageBudgetCaps {
  return {
    maxPixels: positiveInt(maxPixels) ?? DEFAULT_IMAGE_BUDGET.maxPixels,
    maxEdge: positiveInt(maxEdge) ?? DEFAULT_IMAGE_BUDGET.maxEdge,
  }
}

/**
 * 从 /view 的 meta（= x-dsh-view 头）里取预算：{budget:{max_px,max_edge,profile}}。
 * 两个键各自独立回落 —— 后端只补了一半字段时，不该把另一半也丢掉。
 */
export function budgetFromMeta(meta: unknown): ImageBudgetCaps {
  const raw = asRecord(asRecord(meta).budget)
  return caps(raw.max_px, raw.max_edge)
}

/** 单图判定；编号入参一律按动态值处理（meta 里的 width 可能是 undefined 或字符串）。 */
export function assess(
  width: unknown,
  height: unknown,
  budget: ImageBudgetCaps = DEFAULT_IMAGE_BUDGET,
): BudgetAssess {
  const w = Math.max(0, Math.round(Number(width) || 0))
  const h = Math.max(0, Math.round(Number(height) || 0))
  const px = w * h
  const longEdge = Math.max(w, h)
  const maxPx = positiveInt(budget.maxPixels) ?? DEFAULT_IMAGE_BUDGET.maxPixels
  const maxEdge = positiveInt(budget.maxEdge) ?? DEFAULT_IMAGE_BUDGET.maxEdge
  // 0×0 是"不知道尺寸"（后端没回 width/height），不能当合格：宁可不说，也别给个假 ✓
  const fits = px > 0 && px <= maxPx && longEdge <= maxEdge
  const scale = px > 0 ? Math.min(1, Math.sqrt(maxPx / px), maxEdge / longEdge) : 1
  return {
    width: w,
    height: h,
    px,
    maxPx,
    maxEdge,
    fits,
    scale,
    effectiveLongEdge: Math.round(longEdge * scale),
  }
}

/**
 * 回执里的结构化预算块（envelope 用，线上形状与 montage 的收据同口径）：
 * {px, max_px, max_edge, fits, scale, effective_edge} —— 文本行给人看，这块给程序看。
 * 0×0（后端没回尺寸）返回 null：宁可不写，也别塞一个假的 fits。
 */
export function budgetPayload(a: BudgetAssess): {
  px: number
  max_px: number
  max_edge: number
  fits: boolean
  scale: number
  effective_edge: number
} | null {
  if (!(a.px > 0)) return null
  return {
    px: a.px,
    max_px: a.maxPx,
    max_edge: a.maxEdge,
    fits: a.fits,
    scale: Number(a.scale.toFixed(3)),
    effective_edge: a.effectiveLongEdge,
  }
}

/** 百万像素，两位小数；预算与实测用同一单位才比得出来。 */
function mpx(value: number): string {
  return (value / 1_000_000).toFixed(2) + 'M'
}

/**
 * 回执里那一行：合格只写"装得下"，超了写清楚"会被压到多少"。
 * 写倍率而不是只写 ✗，是因为模型需要据此决定"这张图还值不值得读细节"。
 */
export function formatBudgetLine(a: BudgetAssess, label?: string): string {
  if (!(a.px > 0)) return ''
  const prefix = text(label).trim() ? text(label).trim() + ' · ' : ''
  const base = prefix + '预算 ' + mpx(a.px) + '/' + mpx(a.maxPx) + ' px'
  if (a.fits) return base + ' ✓'
  return (
    base +
    ' ✗ 预计被压 ' +
    a.scale.toFixed(2) +
    '×（等效长边 ' +
    String(a.effectiveLongEdge) +
    ' px）'
  )
}

/** 该比例里"装得下、且不比原图更大"的最大档位；没有就返回 null。 */
function largestTierFit(
  tier: SeeTier,
  budget: ImageBudgetCaps,
  limitPx: number,
): { size: number; px: number } | null {
  let best: { size: number; px: number } | null = null
  for (const size of tier.sizes) {
    // 与 validate.ts dimsFor 同口径：长边 = 档位值，短边按比例四舍五入
    const w = size
    const h = Math.round((size * tier.d) / tier.n)
    const px = w * h
    if (px > limitPx) continue
    if (!assess(w, h, budget).fits) continue
    if (!best || px > best.px) best = { size, px }
  }
  return best
}

/**
 * 超预算时给一句建议档位。
 *
 * 为什么按形状挑而不是一律 16:9：换比例会把构图也改掉，那是调用方没要求的事。
 * 为什么同形状里挑最大档：装得下就该往大里给，档位越小模型看到的细节越少。
 * 为什么还要求"不比原图更大"：只超长边（面积很小）的图，硬塞一个更大档位只是换个坑。
 */
export function suggestBudget(budget: ImageBudgetCaps, width: unknown, height: unknown): string {
  const a = assess(width, height, budget)
  if (a.fits || a.px <= 0) return ''
  const want = a.width / a.height
  const ordered = SEE_TIERS.slice().sort(
    (x, y) => Math.abs(Math.log(x.n / x.d / want)) - Math.abs(Math.log(y.n / y.d / want)),
  )
  for (const tier of ordered) {
    const best = largestTierFit(tier, budget, a.px)
    if (best)
      return (
        '建议 aspect=' +
        tier.aspect +
        ' max_size=' +
        String(best.size) +
        '（' +
        mpx(best.px) +
        ' px）'
      )
  }
  // 一档都装不下：别编一个不存在的档位，直说两条真出路
  if (a.px <= a.maxPx)
    return (
      '建议把长边压到 ' +
      String(a.maxEdge) +
      ' px 内（当前 ' +
      String(Math.max(a.width, a.height)) +
      ' px）'
    )
  return '建议调大 image.maxPixels 或换更保守的 image.profile（当前上限 ' + mpx(a.maxPx) + ' px）'
}
