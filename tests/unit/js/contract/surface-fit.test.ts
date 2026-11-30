import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { catalogPayload } from '../../../../runtime/engine.js'
import { pkgPath } from '../../../helpers/pkg'

const surfaceImplDir = pkgPath('runtime', 'py', 'geometry', 'surface_impl')
const surfacePy = [
  fs.readFileSync(pkgPath('runtime', 'py', 'geometry', 'surface.py'), 'utf8'),
  ...fs
    .readdirSync(surfaceImplDir)
    .filter((name) => name.endsWith('.py'))
    .sort()
    .map((name) =>
      fs.readFileSync(pkgPath('runtime', 'py', 'geometry', 'surface_impl', name), 'utf8'),
    ),
].join('\n')
const apiPy = fs.readFileSync(
  pkgPath('runtime', 'py', 'geometry', 'surface_impl', 'api.py'),
  'utf8',
)
const lock = JSON.parse(
  fs.readFileSync(pkgPath('tests', 'fixtures', 'capability.lock.json'), 'utf8'),
)

describe('surface fit/offset/blend contract', () => {
  it('declares fit in the catalog and capability lock', () => {
    const family = (catalogPayload({ full: true }) as any).detail.find(
      (f: any) => f.family === 'surface',
    )
    expect(family.ops).toContain('fit')
    const locked = lock.families.find((f: any) => f.f === 'surface')
    expect(locked.ops).toBe(family.ops.length)
  })

  it('registers real handlers instead of dropping or refusing the ops', () => {
    expect(surfacePy).toContain('def surface_fit(')
    expect(surfacePy).toContain('def surface_blend(')
    expect(surfacePy).toContain('def surface_offset(')
    expect(surfacePy).toMatch(/"fit":\s*surface_fit/)
    expect(surfacePy).not.toContain('M3_NOT_IMPLEMENTED')
    expect(surfacePy).not.toContain('not implemented in pure-python')
    expect(surfacePy).not.toContain('_OCCT_MSG')
  })

  it('labels the approximations and keeps the residual in the receipt', () => {
    expect(surfacePy).toContain('sliced_ring_fit')
    expect(surfacePy).toContain('smoothstep_bridge')
    expect(surfacePy).toContain('vertex_normal')
    expect(surfacePy).toContain('residual_mm')
    expect(surfacePy).toContain('"fit": {')
    expect(surfacePy).toContain('quality": "approximate"')
  })

  // 三个近似 op 的回执都要带 backend/backend_version/fallback_reason，
  // 且值是 numpy 那一套（不新增 op、不改 quality 字面量）。
  it('stamps backend, backend_version and fallback_reason on fit/offset/blend receipts', () => {
    expect(apiPy).toContain('def _backend_fields(')
    expect(apiPy).toContain('"backend": "numpy"')
    expect(apiPy).toContain('"backend_version": _numpy_version()')
    expect(apiPy).toContain('"fallback_reason": ""')
    // 版本号取自 numpy.__version__，取不到给空串（不虚构版本）
    expect(apiPy).toContain('getattr(np, "__version__", "")')
    expect(apiPy).toContain('return ""')
    // 三条路径各自落到 helper 上：fit/offset 就地 update，blend 走薄包装（实现在 objects.py）
    expect(apiPy).toContain('res.update(_backend_fields())')
    expect(apiPy).toContain('body.update(_backend_fields())')
    expect(apiPy).toMatch(/def surface_blend\(\*args, \*\*kwargs\)/)
    expect(apiPy).toContain('_stamp_backend(_surface_blend_impl(')
    // 回执字段只补不抢：已有同名字段不覆盖
    expect(apiPy).toContain('data.setdefault(key, value)')
  })

  it('documents the receipt fields in surface_help without inventing an exact backend', () => {
    expect(apiPy).toContain('"receipt_fields": {')
    const fields = apiPy.slice(apiPy.indexOf('"receipt_fields": {'), apiPy.indexOf('"protocol": ['))
    for (const key of ['backend', 'quality', 'backend_version', 'fallback_reason']) {
      expect(fields, key).toContain('"' + key + '"')
    }
    // 明确：没有 BRep 后端时 backend 恒为 numpy
    expect(fields).toContain('没有 BRep 后端时')
    expect(fields).toContain('backend 恒为 \\"numpy\\"')
    expect(fields).toContain('quality 也恒为 \\"approximate\\"')
  })
})
