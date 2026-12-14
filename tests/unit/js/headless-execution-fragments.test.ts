import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeFallbackLogs } from '../../../runtime/execution/headless/logs.js'
import {
  buildWorkerArgs,
  buildWorkerEnv,
  resolveWorkerEngineMode,
} from '../../../runtime/execution/workers/worker-start.js'

/**
 * headless / worker 侧的两块碎片合并（一个文件装载，用例名与断言逐条保留）：
 *   · headless-logs.test.ts → describe('headless fallback logs')
 *   · worker-start.test.ts  → describe('worker-start launch args and env')
 */

describe('headless fallback logs', () => {
  let tmp = ''
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-headless-logs-'))
  })
  afterEach(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  })

  it('writes stdout and stderr when live streams were unavailable', () => {
    const dir = path.join(tmp, 'logs')
    const logs = writeFallbackLogs(dir, 'stamp', 'run-1', 'out text', 'err text')
    expect(logs).not.toBeNull()
    expect(logs?.stdout).toContain('stdout.log')
    expect(logs?.stderr).toContain('stderr.log')
    expect(fs.readFileSync(String(logs?.stdoutWsl), 'utf8')).toBe('out text')
    expect(fs.readFileSync(String(logs?.stderrWsl), 'utf8')).toBe('err text')
  })

  it('returns null when the log directory cannot be created', () => {
    const blocked = path.join(tmp, 'blocked')
    fs.writeFileSync(blocked, 'file')
    expect(writeFallbackLogs(blocked, 'stamp', 'run-2', 'out', 'err')).toBeNull()
  })
})

describe('worker-start launch args and env', () => {
  it('passes --python-exit-code 1 so import errors do not exit with code 0', () => {
    const args = buildWorkerArgs(9879, 'auto', 'auto', null, null)
    const exitIdx = args.indexOf('--python-exit-code')
    const pyIdx = args.indexOf('--python')
    expect(exitIdx).toBeGreaterThan(-1)
    expect(args[exitIdx + 1]).toBe('1')
    expect(pyIdx).toBeGreaterThan(exitIdx)
  })

  it('prepends runtime/py/core to PYTHONPATH for worker subprocesses', () => {
    const env = buildWorkerEnv({})
    const pyPath = String(env.PYTHONPATH || '')
    const parts = pyPath.split(path.delimiter).filter(Boolean)
    expect(parts.length).toBeGreaterThan(0)
    expect(parts[0].replace(/\\/g, '/')).toMatch(/\/runtime\/py\/core$/)
  })

  it('keeps the .blend render engine when engine is omitted and a file is provided', () => {
    expect(resolveWorkerEngineMode({}, 'D:\\scene.blend')).toBe('keep')
    expect(resolveWorkerEngineMode({ engine: '' }, 'D:\\scene.blend')).toBe('keep')
    expect(resolveWorkerEngineMode({}, null)).toBe('eevee')
    expect(resolveWorkerEngineMode({ engine: 'cycles' }, 'D:\\scene.blend')).toBe('cycles')
  })
})
