import { describe, expect, it } from 'vitest'
import { normalizeShading, validate } from '../../../src/tools/see/validate.js'

describe('blender_see shading normalization', () => {
  it('accepts the documented enum case-insensitively and returns the upper-case value', () => {
    for (const value of ['material', 'Material', 'MATERIAL']) {
      expect(normalizeShading(value)).toBe('MATERIAL')
    }
    expect(normalizeShading('wireframe')).toBe('WIREFRAME')
    expect(normalizeShading('solid')).toBe('SOLID')
    expect(normalizeShading('Rendered')).toBe('RENDERED')
    expect(normalizeShading('  material  ')).toBe('MATERIAL')
  })

  it('leaves an absent shading absent (no default is invented)', () => {
    expect(normalizeShading(undefined)).toBeUndefined()
    expect(normalizeShading(null)).toBeUndefined()
    expect(normalizeShading('')).toBeUndefined()
  })

  it('reports an unknown shading as a structured invalid_params failure', () => {
    const bad = normalizeShading('flat')
    expect(typeof bad).toBe('object')
    if (typeof bad === 'string' || bad === undefined) return
    expect(bad.text).toContain('flat')
    expect(bad.text).toContain('invalid_params')
  })

  it('normalizes custom plan shading (the path that produced the grey model)', () => {
    const plan = validate({
      viewpoint: 'custom',
      from: '9,-9,6',
      look_at: '0,0,1',
      shading: 'material',
      aspect: '1:1',
      max_size: 1024,
    })
    expect('text' in plan).toBe(false)
    if ('text' in plan || plan.kind !== 'frame') return
    expect(plan.shading).toBe('MATERIAL')
  })

  it('normalizes sequence plan shading and rejects unknown values before capture', () => {
    const plan = validate({ mode: 'sequence', viewpoint: 'viewport', shading: 'Material' })
    expect('text' in plan).toBe(false)
    if ('text' in plan || plan.kind !== 'sequence') return
    expect(plan.shading).toBe('MATERIAL')
    const bad = validate({ mode: 'sequence', viewpoint: 'viewport', shading: 'cute' })
    expect('text' in bad).toBe(true)
    if (!('text' in bad)) return
    expect(bad.text).toContain('cute')
  })

  it('normalizes camera plan shading so a worker camera frame honors it', () => {
    const plan = validate({ viewpoint: 'camera', shading: 'material' })
    expect('text' in plan).toBe(false)
    if ('text' in plan || plan.kind !== 'frame') return
    expect(plan.shading).toBe('MATERIAL')
  })
})
