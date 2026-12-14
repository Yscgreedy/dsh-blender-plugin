import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pkgPath } from '../../../helpers/pkg'
import { closeGateWorker, runGate } from '../../../helpers/run-gate'

const SCRIPT = pkgPath('scripts', 'check-exceptions.mjs')
const tmpDirs: string[] = []

type Report = {
  ok: boolean
  entries: number
  kinds: string[]
  failures: string[]
}

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-exceptions-'))
  tmpDirs.push(dir)
  return dir
}

async function run(root: string): Promise<{ status: number | null; report: Report | null }> {
  const result = await runGate(SCRIPT, ['--json', '--root', root])
  let report: Report | null = null
  if (String(result.stdout || '').trim()) report = JSON.parse(String(result.stdout)) as Report
  return { status: result.status, report }
}

function writeRegistry(root: string, entries: unknown[]): void {
  const dir = path.join(root, 'config')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'exceptions.json'),
    JSON.stringify({ version: 1, entries }, null, 2) + '\n',
    'utf8',
  )
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'EXC-TEST-ENTRY',
    kind: 'file-budget',
    path: 'tracked.txt',
    maxLines: 100,
    reason: 'Test fixture entry for the exceptions registry gate.',
    owner: 'tests',
    reviewBy: '2099-12-31',
    ...overrides,
  }
}

afterAll(() => {
  closeGateWorker()
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

describe('exceptions registry', () => {
  it('passes on the checked-in registry', async () => {
    const { status, report } = await run(pkgPath())
    expect(status).toBe(0)
    expect(report).not.toBeNull()
    expect(report!.ok).toBe(true)
    expect(report!.failures).toEqual([])
    expect(report!.kinds).toContain('file-budget')
    expect(report!.entries).toBeGreaterThan(0)
  })

  it('passes for a valid fixture registry', async () => {
    const root = tmpDir()
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'x\n')
    writeRegistry(root, [entry()])
    const { status, report } = await run(root)
    expect(status).toBe(0)
    expect(report!.ok).toBe(true)
    expect(report!.failures).toEqual([])
  })

  it('fails when a registered path does not exist', async () => {
    const root = tmpDir()
    writeRegistry(root, [entry({ id: 'EXC-MISSING-PATH', path: 'runtime/catalog/missing.ts' })])
    const { status, report } = await run(root)
    expect(status).toBe(1)
    expect(report!.ok).toBe(false)
    expect(report!.failures.join('\n')).toContain('path 不存在')
  })

  it('fails when reviewBy is expired or malformed', async () => {
    const root = tmpDir()
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'x\n')
    writeRegistry(root, [entry({ reviewBy: '2020-01-01' })])
    const expired = await run(root)
    expect(expired.status).toBe(1)
    expect(expired.report!.failures.join('\n')).toContain('reviewBy 已过期')

    writeRegistry(root, [entry({ reviewBy: '2026-02-31' })])
    const malformed = await run(root)
    expect(malformed.status).toBe(1)
    expect(malformed.report!.failures.join('\n')).toContain('reviewBy 不是合法 YYYY-MM-DD')
  })

  it('fails when the kind is outside the enum', async () => {
    const root = tmpDir()
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'x\n')
    writeRegistry(root, [entry({ kind: 'permanent-ignore' })])
    const { status, report } = await run(root)
    expect(status).toBe(1)
    expect(report!.failures.join('\n')).toContain('kind 不在枚举内')
  })

  it('fails on duplicate ids and missing fields', async () => {
    const root = tmpDir()
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'x\n')
    writeRegistry(root, [entry(), entry()])
    const duplicate = await run(root)
    expect(duplicate.status).toBe(1)
    expect(duplicate.report!.failures.join('\n')).toContain('id 重复')

    writeRegistry(root, [{ id: 'EXC-NO-OWNER', kind: 'file-budget', path: 'tracked.txt' }])
    const missing = await run(root)
    expect(missing.status).toBe(1)
    expect(missing.report!.failures.join('\n')).toContain('缺少非空字符串字段 owner')
  })

  it('rejects a registry with an unsupported version or shape', async () => {
    const root = tmpDir()
    fs.mkdirSync(path.join(root, 'config'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'config', 'exceptions.json'),
      JSON.stringify({ version: 2, entries: [] }),
    )
    const badVersion = await run(root)
    expect(badVersion.status).toBe(1)
    expect(badVersion.report!.failures.join('\n')).toContain('version 必须为 1')
  })

  it('keeps the phantom runtime/catalog.ts out of the gates', () => {
    const structure = fs.readFileSync(pkgPath('scripts', 'check-structure.mjs'), 'utf8')
    expect(structure).toContain('config/exceptions.json')
    expect(structure).toContain("entry.kind === 'file-budget'")
    expect(structure).not.toContain("new Set(['runtime/catalog.ts'])")
    const baseline = JSON.parse(
      fs.readFileSync(pkgPath('config', 'coverage-baseline.json'), 'utf8'),
    ) as { criticalModules: Record<string, unknown> }
    expect(baseline.criticalModules['runtime/catalog.ts']).toBeUndefined()
  })

  it('requires a positive integer maxLines ratchet on every file-budget entry', async () => {
    const root = tmpDir()
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'x\n')

    const noMax = entry()
    delete noMax.maxLines
    writeRegistry(root, [noMax])
    const missing = await run(root)
    expect(missing.status).toBe(1)
    expect(missing.report!.failures.join('\n')).toContain('maxLines')

    writeRegistry(root, [entry({ maxLines: 0 })])
    const zero = await run(root)
    expect(zero.status).toBe(1)
    expect(zero.report!.failures.join('\n')).toContain('maxLines')

    writeRegistry(root, [entry({ maxLines: 12.5 })])
    const floatCap = await run(root)
    expect(floatCap.status).toBe(1)
    expect(floatCap.report!.failures.join('\n')).toContain('maxLines')
  })

  it('enforces maxLines ratchets against checked-in file-budget files', () => {
    const registry = JSON.parse(fs.readFileSync(pkgPath('config', 'exceptions.json'), 'utf8')) as {
      entries: Array<{ id: string; kind: string; path: string; maxLines?: number }>
    }
    const fileBudgets = registry.entries.filter((e) => e.kind === 'file-budget')
    expect(fileBudgets.length).toBeGreaterThan(0)
    for (const e of fileBudgets) {
      expect(typeof e.maxLines, e.id).toBe('number')
      expect(Number.isInteger(e.maxLines), e.id).toBe(true)
      const actualLines = fs.readFileSync(pkgPath(e.path), 'utf8').split(/\r?\n/).length
      expect(actualLines, e.id + ' (' + e.path + ')').toBeLessThanOrEqual(e.maxLines!)
    }
  })
})
