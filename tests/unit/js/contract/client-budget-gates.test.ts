import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { pkgPath } from '../../../helpers/pkg'
import { closeGateWorker, runGate } from '../../../helpers/run-gate'

const SCRIPT = pkgPath('scripts', 'check-client-budget.mjs')
const CLIENT_DIR = pkgPath('src', 'client')
const PKG = pkgPath('package.json')
const BUDGET = 600

function walkClientJs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkClientJs(full, out)
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

function clientStats() {
  return walkClientJs(CLIENT_DIR)
    .sort()
    .map((file) => ({
      rel: path.relative(pkgPath(), file).split(path.sep).join('/'),
      lines: fs.readFileSync(file, 'utf8').split(/\r?\n/).length,
    }))
}

async function run(env: Record<string, string> = {}) {
  // The gate reads the ceiling from the environment, so the default case has to run
  // with the variable absent rather than inherited from the outer test process.
  const overrides: Record<string, string | undefined> = { DSH_CLIENT_LINE_CEILING: undefined }
  for (const [key, value] of Object.entries(env)) overrides[key] = value
  const result = await runGate(SCRIPT, [], { env: overrides })
  return {
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  }
}

afterAll(() => {
  closeGateWorker()
})

describe('check-client-budget gate', () => {
  it('passes when every client module is within the 600-line per-file budget', async () => {
    const stats = clientStats()
    expect(stats.length).toBeGreaterThanOrEqual(2)
    const max = stats.reduce((a, b) => (b.lines > a.lines ? b : a), stats[0])
    expect(max.lines).toBeLessThanOrEqual(BUDGET)
    const { status, stdout } = await run()
    expect(status).toBe(0)
    expect(stdout).toContain('PASS')
    expect(stdout).toContain('src/client/ ' + stats.length + ' 文件')
    expect(stdout).toContain(max.rel + ' ' + max.lines + '/' + BUDGET + ' 行')
  })

  it('fails when the ceiling is set below the modules', async () => {
    const stats = clientStats()
    const { status, stderr } = await run({ DSH_CLIENT_LINE_CEILING: '10' })
    expect(status).not.toBe(0)
    expect(stderr).toContain('FAIL')
    expect(stderr).toContain(stats[0].rel + ' ' + stats[0].lines + '/10')
  })

  it('fails closed when the ceiling override is not a positive integer', async () => {
    const { status, stderr } = await run({ DSH_CLIENT_LINE_CEILING: 'many' })
    expect(status).not.toBe(0)
    expect(stderr).toContain('必须是正整数')
  })

  it('stays wired into lint right after check-ports, and has a named script', () => {
    const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8')) as { scripts: Record<string, string> }
    const steps = pkg.scripts.lint.split('&&').map((step) => step.trim())
    const budgetAt = steps.indexOf('node scripts/check-client-budget.mjs')
    const portsAt = steps.indexOf('node scripts/check-ports.mjs')
    expect(portsAt).toBeGreaterThan(-1)
    expect(budgetAt).toBe(portsAt + 1)
    expect(pkg.scripts['check:client-budget']).toBe('node scripts/check-client-budget.mjs')
  })
})
