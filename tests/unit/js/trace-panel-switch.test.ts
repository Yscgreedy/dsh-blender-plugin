import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  pruneTraceSessions,
  readTraceConfig,
  resolveTracePolicy,
  tracePanelPayload,
  updateTraceConfig,
  workspaceSlug,
} from '../../../runtime/core/sessions/trace-policy.js'
import { createTraceRecorder } from '../../../runtime/http/trace.js'

const TMP: string[] = []
function tmpTraceFile(): { dir: string; file: string; fallbackDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-policy-'))
  TMP.push(dir)
  return {
    dir,
    file: path.join(dir, 'dsh-blender.trace.json'),
    fallbackDir: path.join(dir, 'default-trace'),
  }
}

afterEach(() => {
  while (TMP.length) {
    const dir = TMP.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
})

describe('three-layer trace config (~/.dsh/dsh-blender.trace.json)', () => {
  it('returns default off config when file does not exist', () => {
    const { file, fallbackDir } = tmpTraceFile()
    const cfg = readTraceConfig(file, fallbackDir)
    expect(cfg).toEqual({
      version: 1,
      global: { level: 'off', dir: fallbackDir, errorsOnly: false },
      workspaces: {},
      sessions: {},
    })
    const eff = resolveTracePolicy(cfg, { rootSessionId: 'sess-1', workspace: 'D:\\works\\a' })
    expect(eff.level).toBe('off')
    expect(eff.errorsOnly).toBe(false)
    expect(eff.source).toBe('default')
    expect(eff.dirSource).toBe('global')
    expect(eff.dir).toBe(path.join(fallbackDir, workspaceSlug('D:/works/a')))
    expect(eff.sessionDir).toBe(path.join(eff.dir, 'sess-1'))
  })

  it('persists global, workspace, and session layers with .bak backup and resolves priority', () => {
    const { file, fallbackDir } = tmpTraceFile()

    // 1. 设置 global
    const g = updateTraceConfig(
      { scope: 'global', level: 'metrics', errorsOnly: false },
      { file, fallbackDir },
    )
    expect(g.ok).toBe(true)
    expect(g.backup).toBeNull()

    // 2. 设置 workspace（带自定义 dir）→ 覆盖 global 并生成 .bak
    const customWsDir = path.join(path.dirname(file), 'ws-a-trace')
    const w = updateTraceConfig(
      {
        scope: 'workspace',
        target: 'D:\\works\\project-a\\',
        level: 'diagnostic',
        dir: customWsDir,
        errorsOnly: true,
      },
      { file, fallbackDir },
    )
    expect(w.ok).toBe(true)
    expect(w.backup).toBe(file + '.bak')
    expect(fs.existsSync(file + '.bak')).toBe(true)

    // 3. 设置 session → 覆盖 workspace
    const s = updateTraceConfig(
      { scope: 'session', target: 'sess-1', level: 'full', errorsOnly: false },
      { file, fallbackDir },
    )
    expect(s.ok).toBe(true)

    // 4. 跨“重启”重新读取文件验证优先级
    const reloaded = readTraceConfig(file, fallbackDir)

    const p1 = resolveTracePolicy(reloaded, {
      rootSessionId: 'sess-1',
      workspace: 'D:/works/project-a',
    })
    expect(p1.level).toBe('full')
    expect(p1.errorsOnly).toBe(false)
    expect(p1.source).toBe('session')
    expect(p1.dir).toBe(customWsDir)
    expect(p1.dirSource).toBe('workspace')

    const p2 = resolveTracePolicy(reloaded, {
      rootSessionId: 'sess-2',
      workspace: 'D:/works/project-a',
    })
    expect(p2.level).toBe('diagnostic')
    expect(p2.errorsOnly).toBe(true)
    expect(p2.source).toBe('workspace')

    const p3 = resolveTracePolicy(reloaded, {
      rootSessionId: 'sess-3',
      workspace: 'D:/works/project-b',
    })
    expect(p3.level).toBe('metrics')
    expect(p3.source).toBe('global')
    expect(p3.dirSource).toBe('global')
  })

  it('removes overrides when switched back to inherit', () => {
    const { file, fallbackDir } = tmpTraceFile()
    updateTraceConfig(
      { scope: 'workspace', target: 'D:/works/a', level: 'diagnostic' },
      { file, fallbackDir },
    )
    updateTraceConfig({ scope: 'session', target: 'sess-1', level: 'full' }, { file, fallbackDir })

    const afterSess = updateTraceConfig(
      { scope: 'session', target: 'sess-1', level: 'inherit' },
      { file, fallbackDir },
    )
    expect(afterSess.ok).toBe(true)
    expect(afterSess.config?.sessions['sess-1']).toBeUndefined()

    const afterWs = updateTraceConfig(
      { scope: 'workspace', target: 'D:/works/a', level: 'inherit' },
      { file, fallbackDir },
    )
    expect(afterWs.ok).toBe(true)
    expect(afterWs.config?.workspaces['D:/works/a']).toBeUndefined()
  })

  it('prunes sessions older than 30 days and caps at 200 entries', () => {
    const now = Date.parse('2026-12-10T00:00:00.000Z')
    const raw: Record<string, { level: 'metrics'; updatedAt: string }> = {
      expired: { level: 'metrics', updatedAt: '2026-11-01T00:00:00.000Z' },
    }
    for (let i = 0; i < 205; i += 1) {
      raw[`sess-${i}`] = {
        level: 'metrics',
        updatedAt: new Date(now - i * 1000).toISOString(),
      }
    }
    const pruned = pruneTraceSessions(raw, now)
    expect(pruned.expired).toBeUndefined()
    expect(Object.keys(pruned).length).toBe(200)
    expect(pruned['sess-0']).toBeDefined()
    expect(pruned['sess-204']).toBeUndefined()
  })

  it('rejects invalid patches without touching the config file and never locks via env', () => {
    const { file, fallbackDir } = tmpTraceFile()
    updateTraceConfig({ scope: 'global', level: 'metrics' }, { file, fallbackDir })
    const before = fs.readFileSync(file, 'utf8')

    expect(updateTraceConfig({ scope: 'global', level: 'inherit' }, { file, fallbackDir }).ok).toBe(
      false,
    )
    expect(
      updateTraceConfig({ scope: 'workspace', target: '', level: 'full' }, { file, fallbackDir })
        .ok,
    ).toBe(false)
    expect(
      updateTraceConfig({ scope: 'session', target: 's1', level: 'bogus' }, { file, fallbackDir })
        .ok,
    ).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)

    const payload = tracePanelPayload(readTraceConfig(file, fallbackDir), {}, true, file)
    expect(payload.locked).toBe(false)
    expect(payload.writable).toBe(true)
  })
})

describe('switching a live recorder (what the panel click does)', () => {
  it('turns recording on and off without rebuilding the Gateway', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-live-'))
    TMP.push(dir)
    expect(createTraceRecorder({ mode: 'off', workDir: dir })).toBeNull()
    const recorder = createTraceRecorder({ mode: '1', workDir: dir })
    expect(recorder).not.toBeNull()
    const entry = {
      ts: '2026-12-05T09:00:00.000Z',
      session: 'sess-a',
      caller: 'agent-main(main)',
      tool: 'blender_py',
      route: '/act',
      target: 'gui',
      op: null,
      ir_ops: null,
      lang: 'py' as const,
      ms: 12,
      ok: true,
      verdict: null,
      error_code: null,
      alias_or_typo_hits: [],
      warns: [],
      code_chars: 20,
      code_lines: 2,
      req_bytes: 40,
      resp_bytes: 20,
    }
    await recorder!.record(entry)
    await recorder!.flush()
    expect(fs.readdirSync(path.join(dir, 'trace')).length).toBe(1)
    recorder!.setMode('off')
    expect(recorder!.mode).toBe('off')
    await recorder!.record(entry)
    await recorder!.flush()
    const file = fs.readdirSync(path.join(dir, 'trace'))[0]
    const lines = fs
      .readFileSync(path.join(dir, 'trace', file), 'utf8')
      .split('\n')
      .filter(Boolean)
    expect(lines.length).toBe(1)
    recorder!.setMode('verbose')
    await recorder!.record({ ...entry, code_preview: 'import bpy' })
    await recorder!.flush()
    const after = fs
      .readFileSync(path.join(dir, 'trace', file), 'utf8')
      .split('\n')
      .filter(Boolean)
    expect(after.length).toBe(2)
  })
})
