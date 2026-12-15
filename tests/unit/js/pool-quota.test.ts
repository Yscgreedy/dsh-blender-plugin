import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_HEADLESS_WORKERS,
  DEFAULT_MAX_VIRTUAL_GUI_INSTANCES,
  MAX_HEADLESS_WORKERS_CEILING,
  POOL_QUOTA_CACHE_MS,
  pinPoolQuotaLimitsForTest,
  poolQuota,
  poolQuotaFailure,
  poolQuotaKey,
  readPoolQuotaLimits,
  resetPoolQuotaCache,
} from '../../../runtime/core/sessions/pool-quota.js'
import {
  VIRTUAL_GUI_DEFAULT_MAX,
  VIRTUAL_GUI_MAX_CEILING,
} from '../../../runtime/display/limits.js'

const dirs: string[] = []

/** 一份临时配置文件：测试不读操作者机器上的 dsh-blender.config.json。 */
function configFile(features: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pool-quota-'))
  dirs.push(dir)
  const file = path.join(dir, 'dsh-blender.config.json')
  fs.writeFileSync(file, JSON.stringify({ features }), 'utf8')
  return file
}

afterEach(() => {
  resetPoolQuotaCache()
  pinPoolQuotaLimitsForTest(null)
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('pool quota config (features.maxVirtualGuiInstances / maxHeadlessWorkers)', () => {
  it('defaults match the machine ceiling and leave the headless pool uncapped', () => {
    const limits = readPoolQuotaLimits([])
    expect(limits.virtualGui).toEqual({
      limit: DEFAULT_MAX_VIRTUAL_GUI_INSTANCES,
      source: 'default',
    })
    expect(DEFAULT_MAX_VIRTUAL_GUI_INSTANCES).toBe(VIRTUAL_GUI_DEFAULT_MAX)
    expect(limits.headless).toEqual({ limit: DEFAULT_MAX_HEADLESS_WORKERS, source: 'default' })
    expect(DEFAULT_MAX_HEADLESS_WORKERS).toBe(0)
  })

  it('reads both keys from the config file and records the file as the source', () => {
    const file = configFile({ maxVirtualGuiInstances: 2, maxHeadlessWorkers: 3 })
    const limits = readPoolQuotaLimits([file])
    expect(limits.virtualGui).toEqual({ limit: 2, source: 'file:' + file })
    expect(limits.headless).toEqual({ limit: 3, source: 'file:' + file })
    expect(poolQuota('virtual-gui', 1, limits)).toMatchObject({ ok: true, available: 1 })
    expect(poolQuota('headless', 2, limits)).toMatchObject({ ok: true, available: 1 })
  })

  it('clamps to the ceilings instead of trusting a typo', () => {
    const file = configFile({ maxVirtualGuiInstances: 99, maxHeadlessWorkers: 999 })
    const limits = readPoolQuotaLimits([file])
    expect(limits.virtualGui.limit).toBe(VIRTUAL_GUI_MAX_CEILING)
    expect(limits.headless.limit).toBe(MAX_HEADLESS_WORKERS_CEILING)
  })

  it('treats an unusable value as the default and says so (never silently opens the pool)', () => {
    const file = configFile({ maxVirtualGuiInstances: 0, maxHeadlessWorkers: -4 })
    const limits = readPoolQuotaLimits([file])
    expect(limits.virtualGui).toEqual({
      limit: DEFAULT_MAX_VIRTUAL_GUI_INSTANCES,
      source: 'invalid:file:' + file,
    })
    expect(limits.headless).toEqual({
      limit: DEFAULT_MAX_HEADLESS_WORKERS,
      source: 'invalid:file:' + file,
    })
    const text = configFile({ maxVirtualGuiInstances: 'many' })
    expect(readPoolQuotaLimits([text]).virtualGui.source).toBe('invalid:file:' + text)
  })

  it('accepts 0 as the explicit "no extra cap" spelling for the headless pool only', () => {
    const file = configFile({ maxHeadlessWorkers: 0 })
    expect(readPoolQuotaLimits([file]).headless).toEqual({ limit: 0, source: 'file:' + file })
    expect(poolQuota('headless', 99, readPoolQuotaLimits([file]))).toMatchObject({
      ok: true,
      limit: 0,
      available: null,
    })
  })

  it('reuses the parse for the cache window and picks up an edit after it', () => {
    const file = configFile({ maxVirtualGuiInstances: 2 })
    expect(readPoolQuotaLimits([file], 1_000).virtualGui.limit).toBe(2)
    fs.writeFileSync(file, JSON.stringify({ features: { maxVirtualGuiInstances: 3 } }), 'utf8')
    expect(readPoolQuotaLimits([file], 1_000 + POOL_QUOTA_CACHE_MS - 1).virtualGui.limit).toBe(2)
    expect(readPoolQuotaLimits([file], 1_000 + POOL_QUOTA_CACHE_MS + 1).virtualGui.limit).toBe(3)
    resetPoolQuotaCache()
    expect(readPoolQuotaLimits([file], 1_000).virtualGui.limit).toBe(3)
  })
})

describe('pool quota verdicts', () => {
  const limits = {
    virtualGui: { limit: 2, source: 'file:test' },
    headless: { limit: 1, source: 'file:test' },
  }

  it('admits while there is room and reports the remainder', () => {
    expect(poolQuota('virtual-gui', 0, limits)).toEqual({
      pool: 'virtual-gui',
      used: 0,
      limit: 2,
      available: 2,
      ok: true,
      reason: 'ok',
      source: 'file:test',
    })
    expect(poolQuota('virtual-gui', 1, limits)).toMatchObject({ ok: true, available: 1 })
  })

  it('refuses at the cap with the pool-specific reason (0 available, not null)', () => {
    expect(poolQuota('virtual-gui', 2, limits)).toMatchObject({
      ok: false,
      used: 2,
      limit: 2,
      available: 0,
      reason: 'virtual_gui_quota',
    })
    expect(poolQuota('headless', 1, limits)).toMatchObject({
      ok: false,
      reason: 'headless_quota',
      available: 0,
    })
  })

  it('never reports a negative remainder when the count overshoots the cap', () => {
    expect(poolQuota('virtual-gui', 5, limits)).toMatchObject({ available: 0, ok: false })
  })

  it('keeps the session/capacity envelope and puts the pool reason in evidence', () => {
    const failure = poolQuotaFailure(poolQuota('virtual-gui', 4, limits))
    expect(failure.ok).toBe(false)
    expect(failure.stage).toBe('session')
    expect(failure.code).toBe('capacity')
    expect(failure.fallback.kind).toBe('degraded')
    expect(failure.evidence).toMatchObject({
      reason: 'virtual_gui_quota',
      pool: 'virtual-gui',
      used: 4,
      limit: 2,
      available: 0,
      source: 'file:test',
      config_key: 'features.maxVirtualGuiInstances',
    })
    expect(failure.root_cause).toContain('4/2')
    expect(failure.fix).toContain('features.maxVirtualGuiInstances')
    expect(poolQuotaFailure(poolQuota('headless', 2, limits)).fix).toContain(
      'features.maxHeadlessWorkers',
    )
  })

  it('names the config key per pool so the fix points at a real line', () => {
    expect(poolQuotaKey('virtual-gui')).toBe('features.maxVirtualGuiInstances')
    expect(poolQuotaKey('headless')).toBe('features.maxHeadlessWorkers')
  })
})
