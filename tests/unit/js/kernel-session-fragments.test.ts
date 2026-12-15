import fs from 'node:fs'
import path from 'node:path'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import { addonErrorDiagnosis, createDoctorApi } from '../../../runtime/core/engine-api/doctor.js'
import type { EngineApiDeps } from '../../../runtime/core/engine-api/index.js'
import { decideHumanEvent } from '../../../runtime/core/sessions/human-edits.js'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import { createKernelInternals } from '../../../runtime/foundation/kernel/api.js'
import type { AddonClient } from '../../../runtime/transport/probes.js'
import { OP_OUTPUT_SCHEMA } from '../../../src/tools/output-schema.js'
import { receiptV2 } from '../../../src/tools/receipt.js'

/**
 * 内核 / 会话 / 工具面的四块小碎片合并（一个文件装载，用例名与断言逐条保留）：
 *   · output-schema.test.ts        → describe('output-schema PTC compatibility')
 *   · gate-deliver-preload.test.ts → describe('gate_deliver preload wiring')
 *   · doctor-addon-error.test.ts   → describe('doctor: non-timeout addon errors ...')
 *   · human-edit-datablocks.test.ts→ describe('#56 datablock & deletion human-edit tracking')
 */

interface RoutingEntry {
  id?: string
  preload?: string
}

describe('output-schema PTC compatibility', () => {
  it('accepts domain-specific verdict strings and nullable warnings in OP_OUTPUT_SCHEMA', () => {
    const schema = valueSchemaSpecToJsonSchema(OP_OUTPUT_SCHEMA)
    const samples = [
      {
        text: 'OP img_digest ok',
        envelope: receiptV2({
          op: 'img_digest',
          verdict: 'needs_scale',
          summary: 'scale unknown',
          warnings: null,
        }),
      },
      {
        text: 'OP img_measure ok',
        envelope: receiptV2({
          op: 'img_measure',
          verdict: 'measured',
          summary: '6 rows',
        }),
      },
      {
        text: 'OP gate_run ok',
        envelope: receiptV2({
          op: 'gate_run',
          verdict: 'pass',
        }),
      },
    ]

    for (const sample of samples) {
      const violations = validateJsonSchemaValue(schema, sample, 'value')
      expect(violations, JSON.stringify(sample)).toEqual([])
    }
  })
})

describe('gate_deliver preload wiring', () => {
  it('ext-gate route preloads deliver and txn alongside gate and audit', () => {
    const raw = fs.readFileSync(path.resolve('config/routing.json'), 'utf8')
    const parsed = JSON.parse(raw) as { routes: RoutingEntry[] }
    const extGate = parsed.routes.find((r) => r.id === 'ext-gate')
    expect(extGate).toBeDefined()
    const mods = String(extGate?.preload ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    expect(mods).toEqual(expect.arrayContaining(['gate', 'audit', 'txn', 'deliver']))
  })

  it('ensureGate injects txn and deliver before gate', async () => {
    const injectedCalls: string[] = []
    const addon: AddonClient = {
      async ensure() {},
      async send(_type, params) {
        const code = typeof params?.code === 'string' ? params.code : ''
        if (code.includes('HAVE ')) {
          return { result: 'HAVE False FP none' }
        }
        injectedCalls.push(code)
        const markers = code.match(/[A-Z0-9_]+_READY/g) ?? []
        return { result: markers.join(' ') || 'OK' }
      },
      close() {},
    }

    const kernel = createKernelInternals({
      RENDER_FLAG_WIN: 'C:\\temp\\render.flag',
      addon,
      injected: new Set<string>(),
    })

    await kernel.ensure.ensureGate()

    const txnIdx = injectedCalls.findIndex((c) => c.includes('TXN_READY'))
    const deliverIdx = injectedCalls.findIndex((c) => c.includes('DELIVER_READY'))
    const gateIdx = injectedCalls.findIndex((c) => c.includes('GATE_READY'))

    expect(txnIdx).toBeGreaterThanOrEqual(0)
    expect(deliverIdx).toBeGreaterThanOrEqual(0)
    expect(gateIdx).toBeGreaterThan(txnIdx)
    expect(gateIdx).toBeGreaterThan(deliverIdx)
  })

  it('ensureBlockout injects view before blockout so view_isolation is available on first call', async () => {
    const injectedCalls: string[] = []
    const addon: AddonClient = {
      async ensure() {},
      async send(_type, params) {
        const code = typeof params?.code === 'string' ? params.code : ''
        if (code.includes('HAVE ')) return { result: 'HAVE False FP none' }
        injectedCalls.push(code)
        const markers = code.match(/[A-Z0-9_]+_READY/g) ?? []
        return { result: markers.join(' ') || 'OK' }
      },
      close() {},
    }
    const kernel = createKernelInternals({
      RENDER_FLAG_WIN: 'C:\\temp\\render.flag',
      addon,
      injected: new Set<string>(),
    })

    await kernel.ensure.ensureBlockout()

    const viewIdx = injectedCalls.findIndex((c) => c.includes('VIEW_READY'))
    const blockoutIdx = injectedCalls.findIndex((c) => c.includes('BLOCKOUT_READY'))
    expect(viewIdx).toBeGreaterThanOrEqual(0)
    expect(blockoutIdx).toBeGreaterThan(viewIdx)
  })
})

/**
 * Regression (PR #75 review): doctor's attribution of a non-timeout addon error.
 *
 * At the time, a clear addon error (such as "AI operations are paused") was
 * followed by a legacy diagnose() that reported "main-thread-busy". 3.1 removed
 * that legacy probe path; the contract is still that a non-timeout addon error
 * is addon-error and is not rewritten as a transport/thread failure.
 */
describe('doctor: non-timeout addon errors are addon-error, not main-thread-busy', () => {
  function fakeE(send: (type: string, params?: unknown, timeoutMs?: number) => Promise<unknown>) {
    return {
      LEDGER: '/tmp/ledger.json',
      RESULTS_DIR: '/tmp/results',
      SESSION_NAME: 'unit-test',
      TRAJ_DIR: '/tmp/traj',
      TRAJ_FULL: false,
      TRAJ_OFF: true,
      addon: { send, instances: [{ instanceId: 'unit-instance', ready: true }] },
      jobSnapshot: () => ({}),
      jobs: new Map(),
      ledgerList: () => [],
      ledgerState: () => ({}),
      runSnapshot: () => ({}),
      runs: new Map(),
      metrics: {},
    } as unknown as EngineApiDeps
  }

  it('builds an addon-error diagnosis that quotes the addonError', () => {
    const d = addonErrorDiagnosis('AI 操作已暂停（用户在 DSH 里暂停了）')
    expect(d.kind).toBe('addon-error')
    expect(String(d.summary)).toContain('AI 操作已暂停')
    expect(String(d.summary)).toContain('不是 main-thread-busy')
    expect(String(d.fix)).toContain('暂停')
    expect(String(d.hint)).toContain('addonError')
  })

  it('does not attach a stale legacy diagnosis payload', async () => {
    const send = vi.fn(async () => {
      throw new Error('AI 操作已暂停（用户在 DSH 里暂停了）')
    })
    const api = createDoctorApi(fakeE(send))

    const out = (await api.doctor()) as Record<string, any>

    expect(out.ok).toBe(false)
    expect(out.addon.kind).toBe('addon-error')
    expect(String(out.addon.summary)).toContain('AI 操作已暂停')
    expect(out.addon.diagnosis).toBeUndefined()
  })
})

describe('#56 datablock & deletion human-edit tracking', () => {
  const caller = { hostId: 'h', dshSessionId: 's', agentId: 'main', role: 'main' as const }

  function attached() {
    const registry = new SessionRegistry(() => [{ instanceId: 'inst-1', ready: true }])
    const result = registry.attach(caller)
    if (!result.ok) throw new Error('attach failed')
    return registry
  }

  it('accepts material, node_tree, world and object deletion records', () => {
    expect(decideHumanEvent('material', { kind: 'material', name: 'Mat_A' })).toMatchObject({
      bucket: 'edit',
    })
    expect(
      decideHumanEvent('node_tree', {
        kind: 'node_tree',
        name: 'Shader Nodetree',
        tree_type: 'ShaderNodeTree',
      }),
    ).toMatchObject({ bucket: 'edit' })
    expect(decideHumanEvent('world', { kind: 'world', name: 'World' })).toMatchObject({
      bucket: 'edit',
    })
  })

  it('blocks matching aspect/exclusive writes on material, node_tree and world edits', () => {
    const registry = attached()
    const recorded = registry.applyHumanEdits('inst-1', [
      { kind: 'material', name: 'Mat_A', revision: 1 },
      { kind: 'node_tree', name: 'Comp', revision: 2, tree_type: 'CompositorNodeTree' },
      { kind: 'world', name: 'World', revision: 3 },
      { kind: 'object', name: 'OldCube', revision: 4, deleted: true, collections: ['COL_A'] },
    ])
    expect(recorded).toBe(4)

    expect(registry.authorizeWrite(caller, undefined, 'aspect:materials').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'aspect:compositor').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'aspect:world').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'aspect:lights').ok).toBe(true)
    expect(registry.authorizeWrite(caller, undefined, 'collection:COL_A').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'exclusive').ok).toBe(false)

    const view = registry.list()[0] as { humanModified: Record<string, unknown> }
    expect(view.humanModified.materials).toEqual([{ name: 'Mat_A', revision: 1 }])
    expect(view.humanModified.node_trees).toEqual([{ name: 'Comp', revision: 2 }])
    expect(view.humanModified.worlds).toEqual([{ name: 'World', revision: 3 }])
    expect(view.humanModified.objects).toEqual([{ name: 'OldCube', revision: 4, deleted: true }])
  })
})
