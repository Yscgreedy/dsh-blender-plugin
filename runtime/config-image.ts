/**
 * 图像像素预算：供应商对"模型输入图像"的二次缩放口径 —— 全仓唯一权威。
 *
 * 为什么需要它：各家供应商在把图送进视觉编码器前会先压到自己的预算（DeepSeek 约 1300×1300
 * ≈1.6M 像素，Anthropic 长边 1568，Gemini 768 级）。超了就被静默重采样：模型看到的不是我们
 * 存的那张图，小特征在编码阶段就没了。插件能做的只有两件事 —— ① 出厂前把图装进预算
 * （生产者侧面积闸，见 runtime/py/render/budget.py）；② 把"预计被压多少"写进回执，
 * 让模型知道"看不清"是预算造成的，而不是自己不行。
 *
 * 三段式与其它配置一致：环境变量 → 配置文件 `image.<键>` → profile 预置。
 * 预置值是按各供应商公开规则估的**估算**，以供应商文档为准；要更保守就换 profile
 * （`image.profile=strict`）或直接写 `image.maxPixels`。
 *
 * 纯函数：env 与文件值都由调用方给，单测不必起进程（tests/unit/js/config-image.test.ts）。
 */
import { isRecord, readString } from './foundation/json.js'

export interface ImageProfile {
  /** 单图像素上限（W×H） */
  maxPixels: number
  /** 单图长边上限（px） */
  maxEdge: number
}

/**
 * profile 预置表。deepseek 是默认值，也是本仓库既有 spec 的口径
 * （openspec/specs/blender-sessions/spec.md: 单图 ≤ 1300×1300 总像素）。
 */
export const IMAGE_PROFILES: Record<string, ImageProfile> = {
  deepseek: { maxPixels: 1_690_000, maxEdge: 1300 },
  anthropic: { maxPixels: 2_458_624, maxEdge: 1568 },
  gemini: { maxPixels: 589_824, maxEdge: 768 },
  strict: { maxPixels: 1_000_000, maxEdge: 1024 },
}

export const DEFAULT_IMAGE_PROFILE = 'deepseek'

/** 兜底档（与 deepseek 同值）：profile 名不认时用它，且**不静默**（source 记 invalid）。 */
const FALLBACK_PROFILE: ImageProfile = { maxPixels: 1_690_000, maxEdge: 1300 }

function presetOf(name: string): ImageProfile {
  const preset = IMAGE_PROFILES[name]
  return preset || FALLBACK_PROFILE
}

export interface ImageBudget {
  maxPixels: number
  maxEdge: number
  profile: string
  /** 每个键的来源：env:… / file:… / profile:… / default / invalid:…（排错用，不参与计算） */
  source: { maxPixels: string; maxEdge: string; profile: string }
}

export const DEFAULT_IMAGE_BUDGET: ImageBudget = {
  maxPixels: FALLBACK_PROFILE.maxPixels,
  maxEdge: FALLBACK_PROFILE.maxEdge,
  profile: DEFAULT_IMAGE_PROFILE,
  source: { maxPixels: 'default', maxEdge: 'default', profile: 'default' },
}

function positiveInt(raw: unknown): number | null {
  const s = readString(raw)
  if (!s || !s.trim()) return null
  const n = Number(s)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.trunc(n)
}

/** 配置文件里的 image 段（缺失或类型不对一律当空段）。 */
function fileImage(cfg: Record<string, unknown>): Record<string, unknown> {
  const image = isRecord(cfg.image) ? cfg.image : null
  return image || {}
}

function pickProfile(
  env: Record<string, string | undefined>,
  file: Record<string, unknown>,
): {
  profile: string
  source: string
} {
  const envRaw = readString(env.DSH_BLENDER_IMAGE_PROFILE)
  if (envRaw && envRaw.trim()) {
    const name = envRaw.trim()
    if (IMAGE_PROFILES[name]) return { profile: name, source: 'env:DSH_BLENDER_IMAGE_PROFILE' }
    return { profile: DEFAULT_IMAGE_PROFILE, source: 'invalid:env:DSH_BLENDER_IMAGE_PROFILE' }
  }
  const fileRaw = readString(file.profile)
  if (fileRaw && fileRaw.trim()) {
    const name = fileRaw.trim()
    if (IMAGE_PROFILES[name]) return { profile: name, source: 'file:image.profile' }
    return { profile: DEFAULT_IMAGE_PROFILE, source: 'invalid:file:image.profile' }
  }
  return { profile: DEFAULT_IMAGE_PROFILE, source: 'default' }
}

function pickNumber(input: {
  envValue: unknown
  envName: string
  fileValue: unknown
  fallback: number
  fileFrom: string
}): { value: number; source: string } {
  const envRaw = readString(input.envValue)
  const env = positiveInt(input.envValue)
  if (env !== null) return { value: env, source: 'env:' + input.envName }
  if (envRaw && envRaw.trim())
    return { value: input.fallback, source: 'invalid:env:' + input.envName }
  const fileRaw = readString(input.fileValue)
  const file = positiveInt(input.fileValue)
  if (file !== null) return { value: file, source: 'file:' + input.fileFrom }
  if (fileRaw && fileRaw.trim())
    return { value: input.fallback, source: 'invalid:file:' + input.fileFrom }
  return { value: input.fallback, source: 'profile' }
}

/**
 * 读出最终预算。优先级：显式 env → 配置文件 → profile 预置 → 内置默认。
 * 单个键非法只影响它自己（回落 profile 并记 invalid），不连坐另外两个键。
 */
export function readImageBudget(
  cfg: Record<string, unknown>,
  env: Record<string, string | undefined>,
  fileFrom: string | null,
): ImageBudget {
  const file = fileImage(cfg)
  const from = String(fileFrom || 'image')
  const profile = pickProfile(env, file)
  const preset = presetOf(profile.profile)
  const maxPixels = pickNumber({
    envValue: env.DSH_BLENDER_IMAGE_MAX_PX,
    envName: 'DSH_BLENDER_IMAGE_MAX_PX',
    fileValue: file.maxPixels,
    fallback: preset.maxPixels,
    fileFrom: from + ':maxPixels',
  })
  const maxEdge = pickNumber({
    envValue: env.DSH_BLENDER_IMAGE_MAX_EDGE,
    envName: 'DSH_BLENDER_IMAGE_MAX_EDGE',
    fileValue: file.maxEdge,
    fallback: preset.maxEdge,
    fileFrom: from + ':maxEdge',
  })
  return {
    maxPixels: maxPixels.value,
    maxEdge: maxEdge.value,
    profile: profile.profile,
    source: {
      maxPixels: maxPixels.source,
      maxEdge: maxEdge.source,
      profile: profile.source,
    },
  }
}

/** 回执/HTTP meta 用的紧凑形状（不把整张 source 表塞进每帧头）。 */
export function imageBudgetPayload(budget: ImageBudget): {
  max_px: number
  max_edge: number
  profile: string
} {
  return { max_px: budget.maxPixels, max_edge: budget.maxEdge, profile: budget.profile }
}
