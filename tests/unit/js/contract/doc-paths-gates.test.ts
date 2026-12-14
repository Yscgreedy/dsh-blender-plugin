import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pkgPath } from '../../../helpers/pkg'
import { closeGateWorker, runGate } from '../../../helpers/run-gate'

const SCRIPT = pkgPath('scripts', 'check-doc-paths.mjs')
const tmpDirs: string[] = []

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-doc-paths-'))
  tmpDirs.push(dir)
  return dir
}

afterAll(() => {
  closeGateWorker()
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

type MissingRef = { doc: string; line: number; target: string }
type Report = {
  ok: boolean
  mode: string
  legacy: { docs: string[]; failures: string[] }
  docs: { extendedCount: number; paths: string[] }
  findings: { inbound: Record<string, number>; orphanDocs: string[]; missingRefs: MissingRef[] }
  baseline: {
    path: string
    present: boolean
    review: null | { owner: string; reviewBy: string; reason: string }
    acceptedOrphans: number
    acceptedMissingRefs: number
    matches: boolean
    newOrphans: string[]
    newMissingRefs: MissingRef[]
  }
}

function write(root: string, relPath: string, content: string): void {
  const file = path.join(root, relPath)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function writePackageJson(root: string): void {
  write(root, 'package.json', JSON.stringify({ name: 'doc-paths-fixture', scripts: {} }, null, 2))
}

async function run(
  root: string,
  extra: string[] = [],
): Promise<{ status: number | null; report: Report | null; stderr: string }> {
  const result = await runGate(SCRIPT, ['--json', '--root', root, ...extra])
  const stdout = String(result.stdout || '').trim()
  return {
    status: result.status,
    report: stdout ? (JSON.parse(stdout) as Report) : null,
    stderr: String(result.stderr || ''),
  }
}

describe('check-doc-paths', () => {
  it('reports the checked-in doc graph in warn mode', async () => {
    const { status, report } = await run(pkgPath())
    expect(status).toBe(0)
    expect(report).not.toBeNull()
    expect(report!.mode).toBe('warn')
    expect(report!.legacy.failures).toEqual([])
    // 28 = 31 − 3：Mixar 差距分析 / 已知问题台账 / 通道已知问题与待修 三份内部文档已于 2026-11-30 下线；
    // 同日新增 docs/待办收益审计-2026-11-30.md（+1）。
    expect(report!.docs.extendedCount).toBe(28)
    expect(report!.findings.orphanDocs).toHaveLength(0)
    // 2026-12-14：宿主契约文档改指现行 Vitest 套件后，3 条 legacy selftest 引用退场，基线从 7 收缩到 4。
    expect(report!.findings.missingRefs).toHaveLength(4)
    expect(report!.baseline.present).toBe(true)
    expect(report!.baseline.review).not.toBeNull()
    expect(report!.baseline.review!.owner).toBeTruthy()
    expect(report!.baseline.review!.reason).toBeTruthy()
    expect(report!.baseline.review!.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(report!.baseline.acceptedOrphans).toBe(0)
    expect(report!.baseline.acceptedMissingRefs).toBe(4)
    expect(report!.baseline.matches).toBe(true)
    expect(report!.findings.missingRefs.map((entry) => entry.doc + ' -> ' + entry.target)).toEqual([
      'docs/宿主集成-接口契约-v2.3增补.md -> runtime/selectionstore.mjs',
      'docs/宿主集成-接口契约-v2.3增补.md -> tests/tui_host_selftest.mjs',
      'MIGRATIONS.md -> docs/宿主集成-接口契约.md',
      'MIGRATIONS.md -> scripts/addons/dsh_blender_bridge/',
    ])
  })

  it('keeps the legacy hard checks: missing link target fails', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'docs/guide.md', '[broken](missing.md)\n')
    const { status, report } = await run(root)
    expect(status).toBe(1)
    expect(report!.legacy.failures.join('\n')).toContain('missing link target: missing.md')
  })

  it('keeps the legacy hard checks: unknown npm script fails', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'docs/guide.md', 'Run npm run does-not-exist to start.\n')
    const { status, report } = await run(root)
    expect(status).toBe(1)
    expect(report!.legacy.failures.join('\n')).toContain('unknown npm script: does-not-exist')
  })

  it('detects orphan docs and ratchets against the baseline', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'docs/a.md', '# A\n')
    write(root, 'docs/b.md', '[A](a.md)\n')
    const first = await run(root)
    expect(first.status).toBe(0)
    expect(first.report!.findings.orphanDocs).toEqual(['docs/b.md'])
    expect(first.report!.baseline.present).toBe(false)
    expect((await run(root, ['--enforce'])).status).toBe(1)
    expect((await run(root, ['--write-baseline'])).status).toBe(0)
    expect((await run(root, ['--enforce'])).status).toBe(0)
    write(root, 'docs/c.md', '# C\n')
    const drifted = await run(root, ['--enforce'])
    expect(drifted.status).toBe(1)
    expect(drifted.report!.baseline.newOrphans).toEqual(['docs/c.md'])
    expect((await run(root)).status).toBe(0)
  })

  it('counts zh/en counterpart links as inbound links', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'README.md', '[中文](docs/zh/README.md)\n')
    write(root, 'docs/zh/README.md', '[English](../../README.md)\n')
    const { status, report } = await run(root, ['--enforce'])
    expect(status).toBe(0)
    expect(report!.findings.orphanDocs).toEqual([])
    expect(report!.findings.inbound['README.md']).toBe(1)
    expect(report!.findings.inbound['docs/zh/README.md']).toBe(1)
  })

  it('finds nonexistent path refs, including inline code, while skipping globs', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'runtime/existing.ts', 'export const x = 1\n')
    write(
      root,
      'docs/refs.md',
      [
        '# refs',
        'See `runtime/missing.ts:run` and `runtime/existing.ts:run`.',
        'Glob src/plugin*.ts and dependency lib/ignored.js are skipped.',
      ].join('\n'),
    )
    write(root, 'docs/archive/link.md', '[g](../guide.md) and runtime/ghost.ts\n')
    write(root, 'docs/guide.md', '# G\n[refs](refs.md)\n')
    const { status, report } = await run(root, ['--enforce'])
    expect(status).toBe(1)
    expect(report!.findings.missingRefs).toEqual([
      { doc: 'docs/refs.md', line: 2, target: 'runtime/missing.ts' },
    ])
    expect(report!.findings.orphanDocs).toEqual([])
  })

  it('treats a line shift as baseline drift, not a new finding', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'docs/refs.md', '# refs\nSee `runtime/missing.ts`\n')
    expect((await run(root, ['--write-baseline'])).status).toBe(0)
    const baselinePath = path.join(root, 'config', 'doc-links-baseline.json')
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as Record<string, unknown>
    baseline.review = { owner: 'docs-owner', reviewBy: '2099-01-01', reason: 'frozen legacy ref' }
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n')
    write(root, 'docs/refs.md', '# refs\n\nSee `runtime/missing.ts`\n')
    const shifted = await run(root, ['--enforce'])
    expect(shifted.status).toBe(0)
    expect(shifted.report!.baseline.matches).toBe(true)
  })

  it('requires a live owner/reason/reviewBy when the baseline accepts missing refs', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'docs/refs.md', '# refs\nSee `runtime/missing.ts`\n')
    expect((await run(root, ['--write-baseline'])).status).toBe(0)
    const baselinePath = path.join(root, 'config', 'doc-links-baseline.json')
    const missingReview = await run(root, ['--enforce'])
    expect(missingReview.status).toBe(1)
    expect(missingReview.report!.legacy.failures.join('\n')).toContain('必须提供 review')

    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as Record<string, unknown>
    baseline.review = { owner: '', reviewBy: '2000-01-01', reason: '   ' }
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n')
    const invalid = await run(root, ['--enforce'])
    expect(invalid.status).toBe(1)
    const invalidText = invalid.report!.legacy.failures.join('\n')
    expect(invalidText).toContain('review.owner 不能为空')
    expect(invalidText).toContain('review.reason 不能为空')
    expect(invalidText).toContain('review 已过期')

    baseline.review = { owner: 'docs-owner', reviewBy: '2099-01-01', reason: 'frozen legacy ref' }
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n')
    expect((await run(root, ['--enforce'])).status).toBe(0)
  })

  it('fails on a missing baseline review even without --enforce', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'docs/refs.md', '# refs\nSee `runtime/missing.ts`\n')
    expect((await run(root, ['--write-baseline'])).status).toBe(0)
    const warn = await run(root)
    expect(warn.status).toBe(1)
    expect(warn.report!.mode).toBe('warn')
    expect(warn.report!.legacy.failures.join('\n')).toContain('必须提供 review')
  })

  it('fails closed on a malformed baseline', async () => {
    const root = tmpDir()
    writePackageJson(root)
    write(root, 'README.md', '# R\n')
    write(root, 'config/doc-links-baseline.json', '{not-json')
    const { status, report } = await run(root)
    expect(status).toBe(1)
    expect(report!.legacy.failures.join('\n')).toContain('baseline 无法读取/解析')
  })
})
