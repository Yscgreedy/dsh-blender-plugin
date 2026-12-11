import { describe, expect, it } from 'vitest'
import { createEngineMetrics, installAddonSend } from '../../../runtime/core/engine/lifecycle.js'
import { runWithInstance } from '../../../runtime/transport/instance-target.js'
import type { AddonClient } from '../../../runtime/transport/probes.js'

interface SendCall {
  type: string
  params: Record<string, unknown> | undefined
  timeoutMs: number | undefined
  opts: { instanceId?: string; noMark?: boolean } | undefined
}

function fakeAddon(calls: SendCall[]): AddonClient {
  return {
    async ensure() {},
    async send(type, params, timeoutMs, opts) {
      calls.push({ type, params, timeoutMs, opts })
      return { ok: true }
    },
    close() {},
  }
}

const ready = () => ({ present: false, stale: true, ageMs: null, info: null })

describe('installAddonSend', () => {
  it('forwards the per-instance routing options to the underlying client', async () => {
    const calls: SendCall[] = []
    const addon = fakeAddon(calls)
    installAddonSend(addon, createEngineMetrics(), ready)

    await addon.send('execute_code', { code: 'print(1)' }, 1234, { instanceId: 'vgui-abc' })

    expect(calls).toHaveLength(1)
    expect(calls[0].type).toBe('execute_code')
    expect(calls[0].params).toEqual({ code: 'print(1)' })
    expect(calls[0].timeoutMs).toBe(1234)
    expect(calls[0].opts).toEqual({ instanceId: 'vgui-abc' })
  })

  it('drives the instance the request resolved when the call names none', async () => {
    const calls: SendCall[] = []
    const addon = fakeAddon(calls)
    installAddonSend(addon, createEngineMetrics(), ready)

    await runWithInstance('vgui-abc', async () => {
      await addon.send('execute_code', { code: 'print(1)' })
    })

    expect(calls).toHaveLength(1)
    expect(calls[0].opts).toEqual({ instanceId: 'vgui-abc' })
  })

  it('keeps an explicit instance option over the request target', async () => {
    const calls: SendCall[] = []
    const addon = fakeAddon(calls)
    installAddonSend(addon, createEngineMetrics(), ready)

    await runWithInstance('vgui-abc', async () => {
      await addon.send('execute_code', {}, 100, { instanceId: 'vgui-explicit', noMark: true })
    })

    expect(calls[0].opts).toEqual({ instanceId: 'vgui-explicit', noMark: true })
  })

  it('leaves the call unqualified outside a request context', async () => {
    const calls: SendCall[] = []
    const addon = fakeAddon(calls)
    installAddonSend(addon, createEngineMetrics(), ready)

    await addon.send('execute_code', {})

    expect(calls[0].opts).toBeUndefined()
  })

  it('clears lastError and lastErrorAt when a subsequent call succeeds', async () => {
    let fail = true
    const addon: AddonClient = {
      async ensure() {},
      async send() {
        if (fail) throw new Error('没有 Blender addon 连接到 Gateway')
        return { ok: true }
      },
      close() {},
    }
    const metrics = createEngineMetrics()
    installAddonSend(addon, metrics, ready)

    await expect(addon.send('execute_code', {})).rejects.toThrow('没有 Blender addon')
    expect(metrics.errors).toBe(1)
    expect(metrics.lastError).toContain('没有 Blender addon')
    expect(metrics.lastErrorAt).not.toBeNull()

    fail = false
    await addon.send('ping', {})
    expect(metrics.errors).toBe(1)
    expect(metrics.lastError).toBeNull()
    expect(metrics.lastErrorAt).toBeNull()
    expect(metrics.lastDiagnosis).toBeNull()
    expect(metrics.lastOkAt).not.toBeNull()
  })
})
