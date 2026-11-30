import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { pkgPath } from '../../helpers/pkg'

// check:occt 只做就绪探测——插件里没有 BRep 后端时必须诚实报 not_installed，
// 给出可执行的 fix（指向 OCCT 接入计划），并且永远不装包、不联网。

const SCRIPT = pkgPath('scripts', 'check-occt.mjs')
const DOC = 'docs/OCCT后端-接入计划.md'
const FIX = 'OCCT 未接入，精确几何不可用；见 ' + DOC

type Check = { id: string; ok: boolean; skipped?: boolean; detail: string }

type Report = {
  ok: boolean
  backend: string
  stage: string
  reason: string
  exact_available: boolean
  quality_now: string
  checks: Check[]
  doc: string
  fix: string
  next: string[]
}

function run(args: string[] = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: pkgPath(),
    encoding: 'utf8',
  })
}

describe('scripts/check-occt.mjs', () => {
  it('reports not_installed with an executable fix while only numpy is wired', () => {
    const r = run(['--check'])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('"ok":false')
    expect(r.stdout).toContain('"reason":"not_installed"')
    expect(r.stdout).toContain('"stage":"config"')
    expect(r.stdout).toContain(FIX)
    // --check 就是默认行为：不传参与传 --check 输出一致
    expect(run().stdout).toBe(r.stdout)
  })

  it('emits machine-readable json with the staged checks', () => {
    const r = run(['--check', '--json'])
    expect(r.status).toBe(1)
    const report = JSON.parse(String(r.stdout)) as Report
    expect(report).toMatchObject({
      ok: false,
      backend: 'occt',
      stage: 'config',
      reason: 'not_installed',
      exact_available: false,
      quality_now: 'approximate',
      doc: DOC,
      fix: FIX,
    })
    expect(report.checks.map((c) => c.id)).toEqual(['config', 'binding', 'worker'])
    expect(report.checks.filter((c) => c.ok)).toEqual([])
    // 第一个失败阶段之后的检查是 skipped，不冒充通过
    expect(report.checks.filter((c) => c.skipped).map((c) => c.id)).toEqual(['binding', 'worker'])
    expect(report.checks[0].detail).toContain('OCCT')
    expect(report.next.join('\n')).toContain(DOC)
  })

  it('never installs or goes online', () => {
    const r = run(['--install'])
    expect(r.status).toBe(2)
    expect(String(r.stderr)).toContain('--install')
    const src = fs.readFileSync(SCRIPT, 'utf8')
    expect(src).not.toMatch(/pip\s+install/)
    expect(src).not.toMatch(/npm\s+i(?:nstall)?\s/)
    expect(src).not.toMatch(/\bhttps?:\/\//)
    expect(src).not.toMatch(/\bfetch\(/)
  })

  it('documents itself with --help and exits 0', () => {
    const r = run(['--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('--check')
    expect(r.stdout).toContain(DOC)
  })
})
