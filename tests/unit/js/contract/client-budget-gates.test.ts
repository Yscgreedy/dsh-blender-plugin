import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pkgPath } from '../../../helpers/pkg'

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

function run(env: Record<string, string> = {}) {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...env }
  if (!('DSH_CLIENT_LINE_CEILING' in env)) delete merged.DSH_CLIENT_LINE_CEILING
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: pkgPath(),
    encoding: 'utf8',
    env: merged,
  })
  return {
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  }
}

describe('check-client-budget gate', () => {
  it('passes when every client module is within the 600-line per-file budget', () => {
    const stats = clientStats()
    expect(stats.length).toBeGreaterThanOrEqual(2)
    const max = stats.reduce((a, b) => (b.lines > a.lines ? b : a), stats[0])
    expect(max.lines).toBeLessThanOrEqual(BUDGET)
    const { status, stdout } = run()
    expect(status).toBe(0)
    expect(stdout).toContain('PASS')
    expect(stdout).toContain('src/client/ ' + stats.length + ' 文件')
    expect(stdout).toContain(max.rel + ' ' + max.lines + '/' + BUDGET + ' 行')
  })

  it('fails when the ceiling is set below the modules', () => {
    const stats = clientStats()
    const { status, stderr } = run({ DSH_CLIENT_LINE_CEILING: '10' })
    expect(status).not.toBe(0)
    expect(stderr).toContain('FAIL')
    expect(stderr).toContain(stats[0].rel + ' ' + stats[0].lines + '/10')
  })

  it('fails closed when the ceiling override is not a positive integer', () => {
    const { status, stderr } = run({ DSH_CLIENT_LINE_CEILING: 'many' })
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
