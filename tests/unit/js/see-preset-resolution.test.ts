/**
 * #17 PR3：只读高对比检视预设（入参归一/冲突）+ 通用分辨率不足告警（无 roi 也能评估）。
 *
 * 这里钉住两件事：preset 只接受文档枚举且不与 shading/overlays 同时给（不静默覆盖）；
 * 没有 px_per_mm 标定或拿不到可见目标尺寸时绝不编告警数字。
 */
import { describe, expect, it } from 'vitest'
import { sceneResolutionWarning } from '../../../src/tools/see/roi.js'
import { normalizePreset, validate } from '../../../src/tools/see/validate.js'
import { workerSeeRequest } from '../../../src/tools/see/execute.js'

const DIMS = { width: 1024, height: 576 }

function okWorker(args: Record<string, unknown>) {
  const req = workerSeeRequest(args)
  if ('envelope' in req) throw new Error('unexpected failure: ' + req.text)
  return req
}

describe('preset=inspection validation', () => {
  it('normalizes case-insensitively and does not invent a default', () => {
    expect(normalizePreset(undefined)).toBeUndefined()
    expect(normalizePreset(' INSPECTION ')).toBe('inspection')
    const bad = normalizePreset('cute')
    expect(bad && typeof bad !== 'string' && bad.text).toContain('invalid_params')
    expect(bad && typeof bad !== 'string' && bad.text).toContain('cute')
  })

  it('carries preset on custom / viewport / camera frame plans', () => {
    const custom = validate({
      viewpoint: 'custom',
      from: '4,-4,3',
      look_at: '0,0,1',
      preset: 'inspection',
    }) as any
    expect(custom.preset).toBe('inspection')
    const roi = validate({ roi: { center: [0, 0, 0], radius: 1 }, preset: 'INSPECTION' }) as any
    expect(roi.preset).toBe('inspection')
    expect((validate({ viewpoint: 'viewport', preset: 'inspection' }) as any).preset).toBe(
      'inspection',
    )
    expect((validate({ viewpoint: 'camera', preset: 'inspection' }) as any).preset).toBe(
      'inspection',
    )
  })

  it('rejects unknown preset, preset+shading/overlays conflicts, sequence and full frame', () => {
    const bad = [
      { viewpoint: 'custom', from: '1,1,1', look_at: '0,0,0', preset: 'cute' },
      {
        viewpoint: 'custom',
        from: '1,1,1',
        look_at: '0,0,0',
        preset: 'inspection',
        shading: 'SOLID',
      },
      {
        viewpoint: 'custom',
        from: '1,1,1',
        look_at: '0,0,0',
        preset: 'inspection',
        overlays: true,
      },
      { viewpoint: 'camera', preset: 'inspection', shading: 'MATERIAL' },
      {
        mode: 'sequence',
        viewpoint: 'custom',
        from: '1,1,1',
        look_at: '0,0,0',
        preset: 'inspection',
      },
      { viewpoint: 'viewport', full: true, preset: 'inspection' },
    ]
    for (const args of bad) {
      const out = validate(args as Record<string, unknown>) as any
      expect(out.envelope?.error?.code, JSON.stringify(args)).toBe('invalid_params')
    }
  })

  it('forwards preset to the worker see spec and rejects sequence/conflict there too', () => {
    expect(okWorker({ target: 'worker:w1', preset: 'INSPECTION' }).spec.preset).toBe('inspection')
    expect(okWorker({ preset: 'inspection', from: '1,1,1', look_at: '0,0,0' }).spec.preset).toBe(
      'inspection',
    )
    for (const args of [
      { preset: 'cute' },
      { preset: 'inspection', shading: 'solid' },
      { preset: 'inspection', overlays: true },
      { mode: 'sequence', preset: 'inspection', seconds: 1, fps: 2 },
    ]) {
      const req = workerSeeRequest(args)
      expect('envelope' in req && (req.envelope as any).error?.code, JSON.stringify(args)).toBe(
        'invalid_params',
      )
    }
  })
})

describe('generic resolution warning (no roi)', () => {
  const scene = (span = 0.01, center = [0, 0, 0]) => ({
    scene_bbox: {
      center,
      span,
      min: center.map((c) => c - span / 2),
      max: center.map((c) => c + span / 2),
      objects: 1,
    },
  })

  it('warns when the visible scene target is below 8 px and gives a reusable roi', () => {
    const warn = sceneResolutionWarning(scene(), 0.5, DIMS)
    expect(warn).toBeTruthy()
    expect(warn).toMatchObject({
      code: 'scene_below_resolution',
      estimated_px: 5,
      threshold_px: 8,
      detail_mm: 10,
      px_per_mm: 0.5,
      source: 'scene_bbox',
    })
    expect(warn!.suggest.roi).toEqual({ center: [0, 0, 0], radius: 0.005 })
    expect(warn!.suggest.estimated_px).toBe(Math.round(1024 / 1.15))
  })

  it('does not warn at exactly 8 px or above', () => {
    expect(sceneResolutionWarning(scene(0.016), 0.5, DIMS)).toBeNull()
    expect(sceneResolutionWarning(scene(0.1), 0.5, DIMS)).toBeNull()
  })

  it('stays silent without calibration or without a usable target size', () => {
    expect(sceneResolutionWarning(scene(), undefined, DIMS)).toBeNull()
    expect(sceneResolutionWarning(scene(), 0, DIMS)).toBeNull()
    expect(sceneResolutionWarning({}, 0.5, DIMS)).toBeNull()
    expect(sceneResolutionWarning({ scene_bbox: { center: [0, 0, 0] } }, 0.5, DIMS)).toBeNull()
  })

  it('prefers the bound fit target over the whole scene when available', () => {
    const meta = {
      fit: { bbox: { center: [1, 2, 3], span: [0.002, 0.004, 0.001] } },
      scene_bbox: { center: [0, 0, 0], span: 1 },
    }
    const warn = sceneResolutionWarning(meta, 0.5, DIMS)
    expect(warn?.code).toBe('scene_below_resolution')
    expect(warn?.estimated_px).toBe(2)
    expect(warn?.detail_mm).toBe(4)
    expect(warn?.source).toBe('fit')
    expect(warn?.suggest.roi).toEqual({ center: [1, 2, 3], radius: 0.002 })
  })
})
