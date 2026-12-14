/**
 * 通道回执里的隔离事实 → 三态判定（issue #35 PR2b）。
 *
 * 现场：为了拍一张"只要 ink 线条"的图，Python 侧必须隐藏别的对象。接线前它直改主视图层的
 * hide_render，同进程另一个子代理渲整机就拍到缺件 —— 而 JS 侧只看到"每通道 ok"，于是判 pass。
 * 现在 Python 会报 view_layer_isolation / isolation_verdict / isolation_reason，本文件钉住：
 *
 *   ① isolation_verdict=pass → 不降级（其余既有口径不变）；
 *   ② isolation_verdict=degraded/fail → 整条通道 degraded（degraded 不是通过）；
 *   ③ 请求了会隔离的通道却没有隔离字段（老后端 / 装置没跑）→ degraded，绝不静默 pass；
 *   ④ 有 view_layer_isolation 但没有 isolation_verdict → degraded（缺判据不算通过）；
 *   ⑤ 不请求隔离通道时行为与接线前逐字节一致（旧作业不许被新规则改写）。
 */
import { describe, expect, it } from 'vitest'

import { channelReceiptFrom } from '../../../runtime/execution/render-channels.js'
import { formatChannels } from '../../../src/tools/job/presenter.js'

const METRICS = { foreground_px: 120, coverage: 0.25, n_components: 2, bbox: [4, 5, 20, 24] }

function payload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    frame: 1,
    channels: [
      { name: 'render', status: 'ok', path: 'D:/out/frame_0001.png', metrics: METRICS },
      { name: 'ink', status: 'ok', path: 'D:/out/channels/ink_0001.png', metrics: METRICS },
    ],
    ink_objects: ['ink_lines'],
    ...extra,
  }
}

const ISOLATION_RECEIPT = {
  passed: {
    device: {
      verdict: 'pass',
      reason: null,
      layer: '_dsh_ro_capture',
      main_view_layer_untouched: true,
    },
    fallback: null,
    path_shift: null,
  },
}

describe('isolation_verdict → 通道三态', () => {
  it('隔离干净退出（pass）→ 通道 verdict 仍是 pass，并把事实留在 evidence 里', () => {
    const receipt = channelReceiptFrom(
      payload({
        view_layer_isolation: ISOLATION_RECEIPT,
        isolation_verdict: 'pass',
        isolation_reason: null,
      }),
      { file: 'D:/a.blend', frames: 1, channels: ['render', 'ink'] },
    )
    expect(receipt?.verdict).toBe('pass')
    expect(receipt?.evidence.isolation.reported).toBe(true)
    expect(receipt?.evidence.isolation.verdict).toBe('pass')
    expect(receipt?.evidence.isolation.degraded_reason).toBe(null)
    expect(receipt?.evidence.isolation.channels).toEqual(ISOLATION_RECEIPT)
    // 既有口径不变：通道状态与指标照旧
    expect(receipt?.channels.map((c) => c.status)).toEqual(['ok', 'ok'])
    expect(receipt?.evidence.skipped).toEqual([])
  })

  it('isolation_verdict=degraded → 整条通道 degraded（全 ok 也不能算通过）', () => {
    const receipt = channelReceiptFrom(
      payload({
        view_layer_isolation: ISOLATION_RECEIPT,
        isolation_verdict: 'degraded',
        isolation_reason: '临时视图层没删掉',
      }),
      { file: 'D:/a.blend', frames: 1, channels: ['render', 'ink'] },
    )
    expect(receipt?.verdict).toBe('degraded')
    expect(receipt?.evidence.isolation.verdict).toBe('degraded')
    expect(receipt?.evidence.isolation.degraded_reason).toBe('临时视图层没删掉')
    expect(receipt?.channels.map((c) => c.status)).toEqual(['ok', 'ok'])
  })

  it('isolation_verdict=fail 也落在 degraded（fail 仍归 render 底图缺失那条规则）', () => {
    const receipt = channelReceiptFrom(
      payload({
        view_layer_isolation: ISOLATION_RECEIPT,
        isolation_verdict: 'fail',
        isolation_reason: null,
      }),
      { file: 'D:/a.blend', frames: 1, channels: ['render', 'ink'] },
    )
    expect(receipt?.verdict).toBe('degraded')
    expect(String(receipt?.evidence.isolation.degraded_reason)).toContain('verdict=fail')
  })

  it('请求了 ink 却没有隔离字段 → degraded + 缺证据写清（老后端/装置没跑）', () => {
    const receipt = channelReceiptFrom(payload(), {
      file: 'D:/a.blend',
      frames: 1,
      channels: ['render', 'ink'],
    })
    expect(receipt?.verdict).toBe('degraded')
    expect(receipt?.evidence.isolation.reported).toBe(false)
    expect(receipt?.evidence.isolation.verdict).toBe(null)
    expect(String(receipt?.evidence.isolation.degraded_reason)).toContain('缺隔离事实')
    expect(String(receipt?.evidence.isolation.degraded_reason)).toContain('ink')
  })

  it('有 view_layer_isolation 但缺 isolation_verdict → degraded（缺判据不算通过）', () => {
    const receipt = channelReceiptFrom(payload({ view_layer_isolation: ISOLATION_RECEIPT }), {
      file: 'D:/a.blend',
      frames: 1,
      channels: ['render', 'ink'],
    })
    expect(receipt?.verdict).toBe('degraded')
    expect(receipt?.evidence.isolation.reported).toBe(true)
    expect(receipt?.evidence.isolation.verdict).toBe(null)
    expect(String(receipt?.evidence.isolation.degraded_reason)).toContain('缺 isolation_verdict')
  })

  it('不请求隔离通道时旧行为不变（没有隔离字段也照样 pass）', () => {
    const receipt = channelReceiptFrom(
      {
        ok: true,
        frame: 1,
        channels: [
          { name: 'render', status: 'ok', path: 'D:/out/frame_0001.png', metrics: METRICS },
          { name: 'alpha', status: 'ok', path: 'D:/out/channels/alpha.png', metrics: METRICS },
        ],
        ink_objects: [],
      },
      { file: 'D:/a.blend', frames: 1, channels: ['render', 'alpha'] },
    )
    expect(receipt?.verdict).toBe('pass')
    expect(receipt?.evidence.isolation.reported).toBe(false)
    expect(receipt?.evidence.isolation.degraded_reason).toBe(null)
  })

  it('skipped 口径保留：ink 缺对象 skip 时 degraded 不会因为隔离 pass 被抬回通过', () => {
    const receipt = channelReceiptFrom(
      {
        ok: true,
        frame: 1,
        channels: [
          { name: 'render', status: 'ok', path: 'D:/out/frame_0001.png', metrics: METRICS },
          { name: 'ink', status: 'skipped', reason: 'no_ink_object' },
        ],
        ink_objects: [],
        isolation_verdict: 'pass',
        isolation_reason: null,
        view_layer_isolation: {},
      },
      { file: 'D:/a.blend', frames: 1, channels: ['render', 'ink'] },
    )
    expect(receipt?.verdict).toBe('degraded')
    expect(receipt?.evidence.skipped).toEqual(['ink'])
    expect(receipt?.channels.find((c) => c.name === 'ink')?.reason).toBe('no_ink_object')
  })

  it('render 底图缺失仍是 fail（隔离判据不参与这条规则）', () => {
    const receipt = channelReceiptFrom(
      {
        ok: true,
        frame: 1,
        channels: [{ name: 'render', status: 'error', reason: 'image_not_found' }],
        isolation_verdict: 'pass',
      },
      { file: 'D:/a.blend', frames: 1, channels: ['render'] },
    )
    expect(receipt?.verdict).toBe('fail')
  })

  it('没收到 CHANNELS 标记（作业崩溃）时也把"缺隔离事实"写进证据', () => {
    const receipt = channelReceiptFrom(undefined, {
      file: 'D:/a.blend',
      frames: 1,
      channels: ['render', 'ink'],
    })
    expect(receipt?.verdict).toBe('degraded')
    expect(receipt?.evidence.channels_receipt).toBe('missing')
    expect(receipt?.evidence.isolation.reported).toBe(false)
    expect(String(receipt?.evidence.isolation.degraded_reason)).toContain('缺隔离事实')
  })

  it('formatChannels 把隔离事实写成一行（degraded 的原因不只藏在 JSON 里）', () => {
    const receipt = channelReceiptFrom(
      payload({ isolation_verdict: 'degraded', isolation_reason: 'main_layer_changed' }),
      { file: 'D:/a.blend', frames: 1, channels: ['render', 'ink'] },
    )
    const out = formatChannels(receipt).join('\n')
    expect(out).toContain('isolation  degraded')
    expect(out).toContain('main_layer_changed')
    expect(out).not.toContain('(no reason reported)')
  })
})
