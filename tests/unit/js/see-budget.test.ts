/**
 * 宿主侧图像预算（src/utils/image-budget.ts）：判定口径、回执文案、镜像 guard。
 *
 * 为什么值得单测：这些数字决定"模型会看到的图会不会被供应商二次缩放"，而错的表现是
 * 图照样出来、只是细节没了 —— 全程没有报错，所以只能靠断言守住。
 *
 * 另有一条 guard：src 的镜像常量必须与 runtime/config-image.ts 的默认档一致，
 * 两边一旦漂移，宿主回执会替后端撒谎（说装得下，其实后端按另一个上限在算）。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_IMAGE_BUDGET,
  assess,
  budgetFromMeta,
  formatBudgetLine,
  suggestBudget,
} from '../../../src/utils/image-budget.js'
import { readImageBudget } from '../../../runtime/config-image.js'
import { dimsFor } from '../../../src/tools/see/validate.js'

describe('assess: 单图预算判定', () => {
  it('1:1 / 1280（1,638,400 px）落在默认预算内', () => {
    const a = assess(1280, 1280, DEFAULT_IMAGE_BUDGET)
    expect(a.px).toBe(1_638_400)
    expect(a.maxPx).toBe(1_690_000)
    expect(a.maxEdge).toBe(1300)
    expect(a.fits).toBe(true)
    expect(a.scale).toBe(1)
    expect(a.effectiveLongEdge).toBe(1280)
  })

  it('同一尺寸在 maxPixels=1,000,000 下超预算，scale≈0.781', () => {
    const a = assess(1280, 1280, { maxPixels: 1_000_000, maxEdge: 1300 })
    expect(a.fits).toBe(false)
    expect(a.scale).toBeCloseTo(0.781, 3)
    // 精确值：面积是唯一约束，sqrt(1e6/1638400)
    expect(a.scale).toBeCloseTo(Math.sqrt(1_000_000 / 1_638_400), 9)
    expect(a.effectiveLongEdge).toBe(1000)
  })

  it('面积没超、长边超了也算不合格（长边是独立的第二条约束）', () => {
    const a = assess(2000, 100, DEFAULT_IMAGE_BUDGET)
    expect(a.px).toBeLessThan(DEFAULT_IMAGE_BUDGET.maxPixels)
    expect(a.fits).toBe(false)
    expect(a.scale).toBeCloseTo(1300 / 2000, 9)
    expect(a.effectiveLongEdge).toBe(1300)
  })

  it('0×0 是"尺寸未知"，不能报合格', () => {
    const a = assess(0, 0, DEFAULT_IMAGE_BUDGET)
    expect(a.px).toBe(0)
    expect(a.fits).toBe(false)
  })

  it('缺省 budget 用默认档，动态值（字符串/undefined/垃圾）按 0 处理而不是 NaN', () => {
    expect(assess(1024, 576)).toEqual(assess(1024, 576, DEFAULT_IMAGE_BUDGET))
    const junk = assess('1024', undefined, DEFAULT_IMAGE_BUDGET)
    expect(junk.width).toBe(1024)
    expect(junk.height).toBe(0)
    expect(junk.px).toBe(0)
  })
})

describe('budgetFromMeta: /view 头里的预算', () => {
  it('优先用 meta.budget 的两个键', () => {
    const caps = budgetFromMeta({ budget: { max_px: 589_824, max_edge: 768, profile: 'gemini' } })
    expect(caps).toEqual({ maxPixels: 589_824, maxEdge: 768 })
  })

  it('meta 为 null / 没有 budget / budget 不是对象 → 回落默认', () => {
    expect(budgetFromMeta(null)).toEqual(DEFAULT_IMAGE_BUDGET)
    expect(budgetFromMeta(undefined)).toEqual(DEFAULT_IMAGE_BUDGET)
    expect(budgetFromMeta({})).toEqual(DEFAULT_IMAGE_BUDGET)
    expect(budgetFromMeta({ budget: 'gemini' })).toEqual(DEFAULT_IMAGE_BUDGET)
    expect(budgetFromMeta({ budget: null })).toEqual(DEFAULT_IMAGE_BUDGET)
  })

  it('坏值只坑它自己那个键（后端补了一半字段时不该丢另一半）', () => {
    expect(budgetFromMeta({ budget: { max_px: 'abc', max_edge: 900 } })).toEqual({
      maxPixels: DEFAULT_IMAGE_BUDGET.maxPixels,
      maxEdge: 900,
    })
    expect(budgetFromMeta({ budget: { max_px: -5, max_edge: 0 } })).toEqual(DEFAULT_IMAGE_BUDGET)
    expect(budgetFromMeta({ budget: { max_px: '1234567' } })).toEqual({
      maxPixels: 1_234_567,
      maxEdge: DEFAULT_IMAGE_BUDGET.maxEdge,
    })
  })
})

describe('formatBudgetLine: 回执里那一行', () => {
  it('合格只报 ✓：M 保留两位', () => {
    expect(formatBudgetLine(assess(1024, 576))).toBe('预算 0.59M/1.69M px ✓')
  })

  it('超预算报倍率与等效长边：1300×2552 被长边压到 1300', () => {
    // 3,317,600 px，longEdge 2552 > 1300 → 真正生效的是长边约束 1300/2552
    expect(formatBudgetLine(assess(1300, 2552))).toBe(
      '预算 3.32M/1.69M px ✗ 预计被压 0.51×（等效长边 1300 px）',
    )
  })

  it('面积约束生效时倍率是 sqrt 关系（长边放得下也照样被压）', () => {
    const line = formatBudgetLine(assess(1300, 2552, { maxPixels: 1_690_000, maxEdge: 4096 }))
    expect(line).toBe('预算 3.32M/1.69M px ✗ 预计被压 0.71×（等效长边 1821 px）')
  })

  it('带 label 时作为前缀（序列帧用它写"几张 × 多大"）', () => {
    expect(formatBudgetLine(assess(1024, 576), '6 张 × 1024×576')).toBe(
      '6 张 × 1024×576 · 预算 0.59M/1.69M px ✓',
    )
  })

  it('尺寸未知（0×0）时干脆不写，不给一句假话', () => {
    expect(formatBudgetLine(assess(0, 0), '附图 0×0')).toBe('')
  })
})

describe('suggestBudget: 超预算时给一档装得下的', () => {
  it('合格时返回空串（没建议可给）', () => {
    expect(suggestBudget(DEFAULT_IMAGE_BUDGET, 1280, 1280)).toBe('')
    expect(suggestBudget(DEFAULT_IMAGE_BUDGET, 0, 0)).toBe('')
  })

  it('按形状挑最小改动的一档：gemini 档下 1:1/1280 → 1:1/768', () => {
    // 768×768 = 589,824 = gemini 的 maxPixels；1024 档就超了
    expect(suggestBudget({ maxPixels: 589_824, maxEdge: 768 }, 1280, 1280)).toBe(
      '建议 aspect=1:1 max_size=768（0.59M px）',
    )
  })

  it('建议的档位真的装得进预算，且与 see 的档位表同口径', () => {
    const budget = { maxPixels: 700_000, maxEdge: 1100 }
    for (const [w, h] of [
      [1280, 720],
      [1024, 1024],
      [1600, 1200],
      [1920, 1080],
    ] as const) {
      const s = suggestBudget(budget, w, h)
      const m = s.match(/^建议 aspect=(\S+) max_size=(\d+)（(\d+\.\d\d)M px）$/)
      expect(m, s).not.toBeNull()
      const dims = dimsFor(String(m![1]), Number(m![2]))
      expect(dims).not.toBeNull()
      const a = assess(dims!.width, dims!.height, budget)
      expect(a.fits, s).toBe(true)
      // 建议的档位必须真的在预算内，而且不比原图更大
      expect(a.px).toBeLessThanOrEqual(w * h)
      expect(m![3] + 'M').toBe((a.px / 1_000_000).toFixed(2) + 'M')
    }
  })

  it('一档都装不下时给的是收长边 / 调预算，而不是编一个不存在的档位', () => {
    const s = suggestBudget({ maxPixels: 40_000, maxEdge: 300 }, 1280, 1280)
    expect(s).not.toContain('aspect=')
    expect(s).toContain('image.maxPixels')
    const edgeOnly = suggestBudget({ maxPixels: 10_000_000, maxEdge: 400 }, 2000, 100)
    expect(edgeOnly).toContain('长边')
    expect(edgeOnly).toContain('400')
  })
})

describe('镜像 guard: src 常量 vs runtime/config-image.ts', () => {
  it('默认档位两处同值（deepseek 1,690,000 / 1300）', () => {
    const runtime = readImageBudget({}, {}, null)
    expect(DEFAULT_IMAGE_BUDGET.maxPixels).toBe(runtime.maxPixels)
    expect(DEFAULT_IMAGE_BUDGET.maxEdge).toBe(runtime.maxEdge)
    expect(runtime.maxPixels).toBe(1_690_000)
    expect(runtime.maxEdge).toBe(1300)
  })

  it('see 的每个合法档位都装得进默认预算（含 camera 的 1280 上限）', () => {
    let checked = 0
    for (const aspect of ['1:1', '4:3', '16:9']) {
      for (const size of [544, 640, 768, 960, 1024, 1152, 1280]) {
        const dims = dimsFor(aspect, size)
        if (!dims) continue
        checked++
        expect(
          assess(dims.width, dims.height, DEFAULT_IMAGE_BUDGET).fits,
          aspect + '/' + size,
        ).toBe(true)
      }
    }
    // 1:1 四档 + 4:3 三档 + 16:9 三档：档位表变了这里就该红
    expect(checked).toBe(10)
  })
})
