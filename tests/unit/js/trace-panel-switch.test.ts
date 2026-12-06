import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  traceSettingView,
  setTraceMode,
  traceWriteTarget,
} from '../../../runtime/core/sessions/trace-policy.js'
import { CONFIG_FILES } from '../../../runtime/config.js'
import { createTraceRecorder } from '../../../runtime/http/trace.js'

// 面板的 trace 开关（2026-12-05）。
//
// 现场：trace 原来只有 DSH_BLENDER_TRACE 一个入口，而 DSH 宿主的 env 分层加载器把整个
// `DSH_` 前缀当 bootstrap-only —— 写进 ~/.dsh/.env 会让宿主启动期抛 DesktopHostFatalError。
// 于是「打开 trace」与「宿主能起来」互斥。这一层把开关搬进 Blender 会话面板：写配置文件，
// 由 Gateway 换掉活着的 recorder。下面钉住三件事：只写一个键、env 钉住时面板只读、热切换不改数据口径。

const TMP: string[] = []
function tmpConfig(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-panel-'))
  TMP.push(dir)
  return path.join(dir, 'dsh-blender.config.json')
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

const env = (file: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  DSH_BLENDER_CONFIG: file,
  ...extra,
})

describe('trace switch in the session panel', () => {
  it('writes only the trace key and keeps the rest of the config file', () => {
    const file = tmpConfig()
    fs.writeFileSync(file, JSON.stringify({ virtualGuiConsent: 'auto', holder: 'me' }), 'utf8')
    const out = setTraceMode('1', env(file))
    expect(out.ok).toBe(true)
    expect(out.mode).toBe('1')
    expect(out.backup).toBe(file + '.bak')
    const written = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(written).toEqual({ virtualGuiConsent: 'auto', holder: 'me', trace: '1' })
    // .bak 是**写之前**的字节：回滚只需要把它拷回来
    expect(JSON.parse(fs.readFileSync(file + '.bak', 'utf8'))).toEqual({
      virtualGuiConsent: 'auto',
      holder: 'me',
    })
  })

  it('never asks for a restart: the returned mode is what the Gateway applies now', () => {
    const file = tmpConfig()
    expect(setTraceMode('verbose', env(file)).mode).toBe('verbose')
    // 同一个值再点一次是幂等的（不重复写 .bak，也不报错）
    const again = setTraceMode('verbose', env(file))
    expect(again.ok).toBe(true)
    expect(again.created).toBe(false)
    expect(traceSettingView('off', env(file)).mode).toBe('verbose')
  })

  it('refuses an unknown mode and leaves the file untouched', () => {
    const file = tmpConfig()
    fs.writeFileSync(file, JSON.stringify({ trace: '1' }), 'utf8')
    const out = setTraceMode('loud', env(file))
    expect(out.ok).toBe(false)
    expect(out.error).toContain('off | 1 | verbose')
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ trace: '1' })
  })

  it('is read-only when the launching environment pins DSH_BLENDER_TRACE', () => {
    const file = tmpConfig()
    const pinned = env(file, { DSH_BLENDER_TRACE: 'verbose' })
    const view = traceSettingView('off', pinned)
    expect(view.locked).toBe(true)
    expect(view.writable).toBe(false)
    expect(view.lockEnv).toBe('DSH_BLENDER_TRACE')
    expect(view.source).toBe('env:DSH_BLENDER_TRACE')
    // 写了也会被 env 盖掉 —— 所以直接拒，而不是造一个「看起来改了」的假象
    const out = setTraceMode('off', pinned)
    expect(out.ok).toBe(false)
    expect(out.error).toContain('DSH_BLENDER_TRACE')
    expect(fs.existsSync(file)).toBe(false)
  })

  it('reads a value written by hand and reports where it came from', () => {
    const file = tmpConfig()
    fs.writeFileSync(file, JSON.stringify({ trace: { mode: 'verbose' } }), 'utf8')
    const view = traceSettingView('off', env(file))
    expect(view.mode).toBe('verbose')
    expect(view.source).toBe('file:' + file + ':trace')
    expect(view.writeTarget).toBe(file)
  })

  it('falls back to the shipped config list when DSH_BLENDER_CONFIG is unset', () => {
    const target = traceWriteTarget({})
    expect(target.file).toMatch(/dsh-blender\.config\.json$/)
    expect(CONFIG_FILES).toContain(target.file)
  })
})

describe('switching a live recorder (what the panel click does)', () => {
  it('turns recording on and off without rebuilding the Gateway', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-live-'))
    TMP.push(dir)
    // 装配时 off：createTraceRecorder 返回 null，面板一点就要现造一个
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
    // 面板切到 off：不再落盘（进程里不必重启）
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
    // 再切回 verbose：同一次会话继续写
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
