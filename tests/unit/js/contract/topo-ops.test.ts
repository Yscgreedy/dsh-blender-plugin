import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { PLAN_CATALOG, PLAN_READ_ONLY } from '../../../../runtime/catalog/data.js'
import { catalogPayload } from '../../../../runtime/engine.js'
import { KERNEL_BOOTSTRAP } from '../../../../runtime/foundation/kernel/bootstrap.js'
import { pkgPath } from '../../../helpers/pkg'

// 编辑模式拓扑 op（geo_extrude / geo_inset / geo_bevel_edges / geo_loopcut /
// geo_knife_cut / geo_bridge_loops）必须出现在契约层、行为矩阵与写路径判定里；
// 实现层（geo_impl/topo.py）走磁盘加载，不进每次 execute_code 的内联载荷。
const GEO_OPS = ['extrude', 'inset', 'bevel_edges', 'loopcut', 'knife_cut', 'bridge_loops']

function family(name: string) {
  const entry = PLAN_CATALOG.find((f: any) => f.f === name)
  if (!entry) throw new Error('missing family ' + name)
  return entry
}

describe('edit-mode topology contract ops', () => {
  it('exposes the six edit-mode ops in the geo family', () => {
    const geo = family('geo')
    for (const op of GEO_OPS) expect(geo.ops, op).toContain(op)
    expect(geo.sk).toContain('geo_extrude')
  })

  it('routes every new op through the catalog json view as a write', () => {
    const structured = catalogPayload({ format: 'json' }) as any
    const rows = new Map<string, any>()
    for (const f of structured.families) for (const o of f.ops) rows.set(o.name, o)
    for (const name of GEO_OPS.map((o) => 'geo_' + o)) {
      expect(rows.has(name), name).toBe(true)
      expect(rows.get(name), name).toMatchObject({ needs_gui: true, read_only: false })
      expect(PLAN_READ_ONLY.has(name), name).toBe(false)
    }
  })

  it('keeps one behavior-matrix row per new op', () => {
    const matrix = fs.readFileSync(pkgPath('tests', 'BEHAVIOR_MATRIX.md'), 'utf8')
    for (const op of GEO_OPS) expect(matrix, 'OP-geo-' + op).toContain('| OP-geo-' + op + ' |')
  })

  it('keeps the topology implementation out of the inline bootstrap payload', () => {
    // 每次 execute_code 都会带上一份 KERNEL_BOOTSTRAP。编辑模式拓扑层（geo_impl/topo.py，约 34 KB）
    // 走磁盘加载（geo.py 用 K.kernel_boot_path 反查包内路径），不许再内联进来 ——
    // 内联会把载荷从 ~113 KB 推到 ~147 KB，而且没有别的门会拦它。
    expect(KERNEL_BOOTSTRAP).not.toContain('_dsh_geo_topo_src')
    expect(KERNEL_BOOTSTRAP.length).toBeLessThan(125_000)
  })
})
