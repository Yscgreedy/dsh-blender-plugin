import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pkgPath } from '../../../helpers/pkg'
import { closeGateWorker, runGate } from '../../../helpers/run-gate'

/**
 * 用户/运维文档的散文门（scripts/check-agent-prose.mjs）。
 *
 * AGENTS.md / llms.txt / skills 早就有 `blender_run` · `action="txn"` · 过时工具数的硬门，
 * 活跃的用户文档（README 双语 + 安装/操作/配置/部署/清单 + 随包 skill README/NOTICE）却没人守 ——
 * 现场就出现「文档说 blender_run、工具面已经叫 blender_job」。这里钉住同一套判据也覆盖它们，
 * 并钉住历史文档（CHANGELOG / MIGRATIONS / docs/archive）不被误伤。
 */
const SCRIPT = pkgPath('scripts', 'check-agent-prose.mjs')
const tmpDirs: string[] = []

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-prose-'))
  tmpDirs.push(dir)
  return dir
}

afterAll(() => {
  closeGateWorker()
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

/** A minimal repo the gate can walk: lock + gateway config + package.json + the doc under test. */
function fixture(relPath: string, body: string): string {
  const root = tmpDir()
  const write = (rel: string, content: string) => {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, 'utf8')
  }
  write('package.json', JSON.stringify({ name: 'fixture', scripts: {} }, null, 2))
  write(
    'tests/fixtures/capability.lock.json',
    JSON.stringify({ tools_count: 7, ops_count: 283, families_count: 39 }, null, 2),
  )
  write('config/gateway.json', JSON.stringify({ addon: { protocol: 12 } }, null, 2))
  write('AGENTS.md', '# AGENTS\n\n## Hard invariants\n\n## Disclosure\n\n## References\n')
  write(relPath, body)
  return root
}

async function run(
  root: string,
): Promise<{ status: number | null; stderr: string; stdout: string }> {
  const result = await runGate(SCRIPT, [], { cwd: root, env: { DSH_PROSE_ROOT: root } })
  return {
    status: result.status,
    stderr: String(result.stderr || ''),
    stdout: String(result.stdout || ''),
  }
}

describe('check-agent-prose covers the active user docs', () => {
  it('keeps the checked-in repository clean', async () => {
    const result = await run(pkgPath())
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('check-agent-prose: PASS')
  })

  it.each([
    'README.md',
    'docs/zh/README.md',
    'docs/AI-安装提示词.md',
    'docs/操作教程.md',
    'docs/配置参考.md',
    'docs/部署SOP.md',
    'docs/给第三方的安装清单.md',
    'skills/blender-modeling/README.md',
    'skills/blender-modeling/NOTICE.md',
  ])('%s rejects the retired blender_run tool', async (relPath) => {
    const result = await run(fixture(relPath, '# doc\n\nUse `blender_run` to submit jobs.\n'))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('blender_run')
    expect(result.stderr).toContain(relPath)
  })

  it.each(['README.md', 'docs/zh/README.md', 'docs/操作教程.md'])(
    '%s rejects the retired action="txn"',
    async (relPath) => {
      const result = await run(
        fixture(relPath, '# doc\n\nblender_session(action="txn", op="mark")\n'),
      )
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('blender_tx')
    },
  )

  it.each(['README.md', 'docs/zh/README.md', 'docs/AI-安装提示词.md', 'docs/配置参考.md'])(
    '%s rejects a stale tool count',
    async (relPath) => {
      const result = await run(fixture(relPath, '# doc\n\nThe plugin exposes 6 model tools.\n'))
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('tool count')
    },
  )

  it.each(['llms.txt', 'extension/README.md', 'docs/操作教程.md'])(
    '%s rejects retired selection-push commands and routes',
    async (relPath) => {
      const cmdRes = await run(fixture(relPath, '# doc\n\nCall `send_selection_to_dsh`.\n'))
      expect(cmdRes.status).toBe(1)
      expect(cmdRes.stderr).toContain('selection-push')
      const routeRes = await run(fixture(relPath, '# doc\n\nPOST `/host/selection/latest`\n'))
      expect(routeRes.status).toBe(1)
      expect(routeRes.stderr).toContain('/host/selection')
    },
  )

  it('accepts the current 7-tool wording', async () => {
    const root = fixture(
      'README.md',
      '# doc\n\nThe plugin exposes 7 model tools: `blender_job`, `blender_tx`.\n',
    )
    const result = await run(root)
    expect(result.status, result.stderr).toBe(0)
  })

  it('leaves historical records alone (CHANGELOG / MIGRATIONS / archive)', async () => {
    const root = fixture(
      'CHANGELOG.md',
      '# CHANGELOG\n\n- v3.0: 6 tools, `blender_run`, `blender_session(action="txn")`.\n',
    )
    for (const rel of [
      'MIGRATIONS.md',
      'docs/archive/2026-11-20-x.md',
      'docs/发布后跟进-3.x.md',
      'docs/宿主集成-接口契约-v2.3增补.md',
      'docs/examples/demo/results.md',
    ]) {
      const file = path.join(root, rel)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(
        file,
        '# history\n\n6 tools · `blender_run` · `blender_session(action="txn")`\n',
        'utf8',
      )
    }
    const result = await run(root)
    expect(result.status, result.stderr).toBe(0)
  })
})
