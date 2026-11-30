// 薄路由的能力面门：这三条路由只声明自己需要的 port，不再 import 整个 HttpRouteDeps。
// 背景见 AXIOMATIC-AUDIT.md §6.3（单路由类型闭包 169/306）：先让示范路由可量测地降下来，
// 再按同一模式推其余路由；门的作用是防止回退到 `from './deps.js'`。
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { pkgPath } from '../../../helpers/pkg'

const ROUTES = pkgPath('runtime', 'http', 'routes')
const THIN = [
  'frame',
  'view',
  'headless',
  'loop',
  'perf',
  'opt',
  'preset',
  'txn',
  'job',
  'worker',
  'commands',
  'plan',
  'act',
  'health',
]

describe('thin route ports', () => {
  it.each(THIN)('%s.ts imports ports.ts, not deps.ts', (name) => {
    const src = fs.readFileSync(path.join(ROUTES, name + '.ts'), 'utf8')
    expect(src).toContain("from './ports.js'")
    expect(src).not.toContain("from './deps.js'")
  })

  it('ports.ts stays free of the heavy deps', () => {
    const src = fs.readFileSync(path.join(ROUTES, 'ports.ts'), 'utf8')
    expect(src).not.toContain("from './deps.js'")
    expect(src).not.toContain('core/')
    expect(src).not.toContain('execution/')
    expect(src).not.toContain('gateway/')
  })

  it('job.ts has no legacy read path (one engine, one read surface)', () => {
    const src = fs.readFileSync(path.join(ROUTES, 'job.ts'), 'utf8')
    expect(src).not.toContain('engine.job')
    expect(src).not.toContain('LEGACY_READ_OPS')
    expect(src).toContain('legacy_job_surface_retired')
  })

  it('deps.ts re-exports objArg from ports (one definition)', () => {
    const deps = fs.readFileSync(path.join(ROUTES, 'deps.ts'), 'utf8')
    expect(deps).toContain("export { objArg } from './ports.js'")
  })
})
