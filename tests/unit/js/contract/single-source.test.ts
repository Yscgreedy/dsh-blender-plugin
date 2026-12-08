import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { catalogPayload, PLAN_READ_ONLY_OPS } from '../../../../runtime/engine.js'
import { pkgPath } from '../../../helpers/pkg'

interface CatalogView {
  families: string[]
  ops_count: number
}
const payload = (opts?: unknown): CatalogView => catalogPayload(opts) as unknown as CatalogView

// the read-only plan whitelist is derived from the engine, the frozen
// baseline must match it name by name, and the hand-written family/op counts in
// the model-facing description must equal what the catalog computes.

describe('single source of truth', () => {
  const baseline: string[] = JSON.parse(
    fs.readFileSync(pkgPath('tests', 'fixtures', 'plan_readonly.baseline.json'), 'utf8'),
  )
  const derived = [...PLAN_READ_ONLY_OPS]

  it('derives the read-only whitelist from the baseline', () => {
    expect(derived.length).toBeGreaterThanOrEqual(40)
    expect(new Set(derived).size).toBe(derived.length)
    expect([...derived].sort()).toEqual([...baseline].sort())
  })

  it('server consumes the derived constant instead of a hand copy', () => {
    const writeSkip = fs.readFileSync(pkgPath('runtime', 'http', 'write-skip.ts'), 'utf8')
    expect(writeSkip).toContain("'/plan': PLAN_READ_ONLY_OPS")
  })

  it('keeps the op tool description counts equal to the catalog', () => {
    const catalog = payload({})
    const source = fs.readFileSync(pkgPath('src', 'tools', 'op', 'index.ts'), 'utf8')
    const match = source.match(/(\d+) family \/ (\d+) op/)
    expect(match).not.toBeNull()
    expect(Number(match![1])).toBe(catalog.families.length)
    expect(Number(match![2])).toBe(catalog.ops_count)
  })

  it('points AGENTS.md to capability.lock.json and gateway.json, and keeps lock counts equal to the catalog', () => {
    const agents = pkgPath('AGENTS.md')
    expect(fs.existsSync(agents)).toBe(true)
    const text = fs.readFileSync(agents, 'utf8')
    expect(text).toContain('tests/fixtures/capability.lock.json')
    expect(text).toContain('config/gateway.json')

    const lock = JSON.parse(
      fs.readFileSync(pkgPath('tests', 'fixtures', 'capability.lock.json'), 'utf8'),
    )
    const gateway = JSON.parse(fs.readFileSync(pkgPath('config', 'gateway.json'), 'utf8'))
    const catalog = payload({})
    expect(lock.families_count).toBe(catalog.families.length)
    expect(lock.ops_count).toBe(catalog.ops_count)
    expect(gateway.addon.protocol).toBe(12)
  })

  it('keeps the count sync script runnable against the built runtime', () => {
    const out = execFileSync(process.execPath, [pkgPath('scripts', 'sync_counts.mjs'), '--dry'], {
      cwd: pkgPath(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    expect(out).toContain('需改 0 个文件')
  })
})
