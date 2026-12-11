import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildWorkerArgs,
  buildWorkerEnv,
  resolveWorkerEngineMode,
} from '../../../runtime/execution/workers/worker-start.js'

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
