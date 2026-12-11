import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createKernelInternals } from '../../../runtime/foundation/kernel/api.js'
import type { AddonClient } from '../../../runtime/transport/probes.js'

interface RoutingEntry {
  id?: string
  preload?: string
}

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
})
