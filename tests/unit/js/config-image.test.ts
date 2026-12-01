/**
 * runtime/config-image.ts：图像像素预算的三段式解析。
 *
 * 为什么值得单测：这四个值是"模型会看到的图装不装得进供应商预算"的唯一权威，
 * 解析错一位就会让所有生产者（montage / qc sheet / visualreport）按错的面积出图，
 * 而且错得很安静（图照样出来，只是被供应商二次缩放）。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_IMAGE_BUDGET,
  DEFAULT_IMAGE_PROFILE,
  imageBudgetPayload,
  readImageBudget,
} from '../../../runtime/config-image.js'

// 常量表用字面值，避免 noUncheckedIndexedAccess 下的 "possibly undefined"（值本身由 config-image 单测守住）
const PRESET = {
  deepseek: { maxPixels: 1_690_000, maxEdge: 1300 },
  gemini: { maxPixels: 589_824, maxEdge: 768 },
}

describe('image budget defaults', () => {
  it('defaults to the deepseek profile (1300×1300 = 1,690,000 px)', () => {
    const b = readImageBudget({}, {}, null)
    expect(b.profile).toBe('deepseek')
    expect(b.maxPixels).toBe(1_690_000)
    expect(b.maxEdge).toBe(1300)
    expect(b.source).toEqual({ maxPixels: 'profile', maxEdge: 'profile', profile: 'default' })
  })

  it('keeps the 1:1 / 1280 see tier inside the default budget', () => {
    const b = readImageBudget({}, {}, null)
    // spec 的最大档位：1280×1280 = 1,638,400 —— 必须留在预算内，否则 see 的最大档位自己就违规
    expect(1280 * 1280).toBeLessThanOrEqual(b.maxPixels)
    expect(1280).toBeLessThanOrEqual(b.maxEdge)
  })

  it('exposes a compact payload for HTTP meta / receipts', () => {
    expect(imageBudgetPayload(DEFAULT_IMAGE_BUDGET)).toEqual({
      max_px: 1_690_000,
      max_edge: 1300,
      profile: DEFAULT_IMAGE_PROFILE,
    })
  })
})

describe('profile selection', () => {
  it('switches the whole preset (gemini is the conservative one)', () => {
    const b = readImageBudget({}, { DSH_BLENDER_IMAGE_PROFILE: 'gemini' }, null)
    expect(b.profile).toBe('gemini')
    expect(b.maxPixels).toBe(PRESET.gemini.maxPixels)
    expect(b.maxEdge).toBe(PRESET.gemini.maxEdge)
    expect(b.source.profile).toBe('env:DSH_BLENDER_IMAGE_PROFILE')
    // 1:1/1280 在 gemini 档下是超预算的 —— 回执靠这一点给出 suggest
    expect(1280 * 1280).toBeGreaterThan(b.maxPixels)
  })

  it('reads the profile from the config file and lets env win over it', () => {
    const cfg = { image: { profile: 'anthropic' } }
    expect(readImageBudget(cfg, {}, null).profile).toBe('anthropic')
    expect(readImageBudget(cfg, { DSH_BLENDER_IMAGE_PROFILE: 'strict' }, null).profile).toBe(
      'strict',
    )
  })

  it('falls back loudly on an unknown profile (invalid:*, not default)', () => {
    const b = readImageBudget({}, { DSH_BLENDER_IMAGE_PROFILE: 'nope' }, null)
    expect(b.profile).toBe(DEFAULT_IMAGE_PROFILE)
    expect(b.source.profile).toBe('invalid:env:DSH_BLENDER_IMAGE_PROFILE')
  })
})

describe('per-key resolution', () => {
  it('env overrides the profile, file overrides the profile, env overrides file', () => {
    const cfg = { image: { maxPixels: 900_000, maxEdge: 1000 } }
    const fromFile = readImageBudget(cfg, {}, 'dsh-blender.config.json')
    expect(fromFile.maxPixels).toBe(900_000)
    expect(fromFile.maxEdge).toBe(1000)
    expect(fromFile.source).toMatchObject({
      maxPixels: 'file:dsh-blender.config.json:maxPixels',
      maxEdge: 'file:dsh-blender.config.json:maxEdge',
    })
    const fromEnv = readImageBudget(
      cfg,
      { DSH_BLENDER_IMAGE_MAX_PX: '1234567', DSH_BLENDER_IMAGE_MAX_EDGE: '1024' },
      'dsh-blender.config.json',
    )
    expect(fromEnv.maxPixels).toBe(1_234_567)
    expect(fromEnv.maxEdge).toBe(1024)
    expect(fromEnv.source.maxPixels).toBe('env:DSH_BLENDER_IMAGE_MAX_PX')
  })

  it('one bad key does not take the other down', () => {
    const b = readImageBudget(
      {},
      { DSH_BLENDER_IMAGE_MAX_PX: '0', DSH_BLENDER_IMAGE_MAX_EDGE: '900' },
      null,
    )
    expect(b.maxPixels).toBe(PRESET.deepseek.maxPixels)
    expect(b.maxEdge).toBe(900)
    expect(b.source.maxPixels).toBe('invalid:env:DSH_BLENDER_IMAGE_MAX_PX')
    expect(b.source.maxEdge).toBe('env:DSH_BLENDER_IMAGE_MAX_EDGE')
  })

  it('rejects NaN / negative / empty rather than half-applying them', () => {
    for (const bad of ['abc', '-5', '  ', 'NaN']) {
      const b = readImageBudget({}, { DSH_BLENDER_IMAGE_MAX_PX: bad }, null)
      expect(b.maxPixels).toBe(PRESET.deepseek.maxPixels)
    }
    const zeroFromFile = readImageBudget({ image: { maxEdge: 0 } }, {}, null)
    expect(zeroFromFile.maxEdge).toBe(PRESET.deepseek.maxEdge)
    expect(zeroFromFile.source.maxEdge).toBe('invalid:file:image:maxEdge')
  })
})
