import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GATEWAY_RESTART_LIMIT,
  canRestartGateway,
  gatewayRestartBackoffMs,
  gatewayRestartState,
  noteGatewayRestartFailure,
  noteGatewayRestartSuccess,
  resetGatewayRestartBudget,
} from '../../../src/host/backend/restart.js'
import * as backend from '../../../src/host/backend/index.js'
import { startGatewayWatchdog } from '../../../src/host/backend/watchdog'
import {
  publishPresence,
  setPresencePublisher,
} from '../../../runtime/core/sessions/presence-publish.js'
import type { PresencePush } from '../../../runtime/core/sessions/presence-publish.js'
import { presenceCode } from '../../../runtime/gateway/presence-push.js'
import type { SessionRecord } from '../../../runtime/core/sessions/types.js'
import { closedPort } from '../../helpers/fake-backend.mjs'

/**
 * Gateway 后端生命周期三件套合并（一个文件装载，用例名与断言逐条保留）：
 *   · gateway-restart.test.ts  → describe('Gateway bounded restart policy')
 *   · gateway-watchdog.test.ts → describe('shared Gateway watchdog')
 *   · presence-push.test.ts    → describe('3.1 presence delivery')
 */

describe('Gateway bounded restart policy', () => {
  it('backs off exponentially and caps at 30 s', () => {
    expect(gatewayRestartBackoffMs(1)).toBe(1000)
    expect(gatewayRestartBackoffMs(2)).toBe(2000)
    expect(gatewayRestartBackoffMs(3)).toBe(4000)
    expect(gatewayRestartBackoffMs(4)).toBe(8000)
    expect(gatewayRestartBackoffMs(5)).toBe(16000)
    expect(gatewayRestartBackoffMs(6)).toBe(30000)
    expect(gatewayRestartBackoffMs(60)).toBe(30000)
  })

  it('stops after five consecutive failures until an explicit reset', () => {
    resetGatewayRestartBudget()
    const base = 1_000_000
    for (let i = 1; i <= GATEWAY_RESTART_LIMIT; i++) {
      expect(canRestartGateway(base + 10 * 60_000)).toBe(true)
      noteGatewayRestartFailure(base)
    }
    expect(gatewayRestartState().failures).toBe(GATEWAY_RESTART_LIMIT)
    expect(canRestartGateway(base + 24 * 60 * 60_000)).toBe(false)
    resetGatewayRestartBudget()
    expect(canRestartGateway(base)).toBe(true)
  })

  it('does not restart inside the backoff window', () => {
    resetGatewayRestartBudget()
    noteGatewayRestartFailure(10_000)
    expect(canRestartGateway(10_000)).toBe(false)
    expect(canRestartGateway(10_999)).toBe(false)
    expect(canRestartGateway(11_000)).toBe(true)
    noteGatewayRestartSuccess()
    expect(canRestartGateway(11_000)).toBe(true)
  })
})

describe('shared Gateway watchdog', () => {
  const disposers: Array<() => void> = []

  afterEach(() => {
    while (disposers.length) disposers.pop()?.()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('returns an idempotent stop disposer and cleans up its interval', async () => {
    const port = await closedPort()
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')
    const stop = startGatewayWatchdog(port, { intervalMs: 60000, unrefTimer: true })
    disposers.push(stop)
    stop()
    stop()
    expect(clearSpy).toHaveBeenCalledTimes(2)
  })

  it('only touches the child handle when port-level recovery is disabled', async () => {
    vi.useFakeTimers()
    vi.spyOn(backend, 'probe').mockResolvedValue(false)
    vi.spyOn(backend, 'ensureBackend').mockResolvedValue(false)
    const held = vi.spyOn(backend, 'killChildHandle').mockReturnValue(false)
    const byPort = vi.spyOn(backend, 'killBackendByCmd').mockReturnValue([])
    disposers.push(startGatewayWatchdog(39888, { intervalMs: 100, ownChildOnly: true }))
    await vi.advanceTimersByTimeAsync(201)
    expect(held).toHaveBeenCalledOnce()
    expect(byPort).not.toHaveBeenCalled()
    resetGatewayRestartBudget()
  })

  it('unrefs the interval only when asked, so one-shot CLIs can exit', async () => {
    // 15 s watchdog 若一直带引用，`dsh <profile> --help` / `dsh headless …` 跑完也退不出：
    // 事件循环永远有一个活跃 timer。这里直接看句柄的 hasRef 状态，而不是只看传参。
    const port = await closedPort()
    const real = globalThis.setInterval
    const handles: Array<ReturnType<typeof setInterval>> = []
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const handle = real(fn, ms)
      handles.push(handle)
      return handle
    }) as typeof globalThis.setInterval)
    const plain = startGatewayWatchdog(port, { intervalMs: 60000 })
    const unrefd = startGatewayWatchdog(port, { intervalMs: 60000, unrefTimer: true })
    disposers.push(plain, unrefd)
    expect(handles).toHaveLength(2)
    expect(handles[0].hasRef()).toBe(true)
    expect(handles[1].hasRef()).toBe(false)
    spy.mockRestore()
  })
})

describe('3.1 presence delivery', () => {
  afterEach(() => setPresencePublisher(null))

  const session = (over: Record<string, unknown> = {}): SessionRecord =>
    ({
      kind: 'user-gui',
      instanceId: 'inst-1',
      paused: false,
      ...over,
    }) as unknown as SessionRecord

  it('embeds the snapshot in add-on code that resolves the extension package', () => {
    const push: PresencePush = {
      instanceId: 'inst-1',
      paused: true,
      agents: [{ displayName: 'agent-main', view: { viewpoint: 'viewport' } }],
    }
    const code = presenceCode(push)
    expect(code).toContain('presence_draw')
    expect(code).toContain('set_presence')
    expect(code).toContain('import sys, importlib, json')
    expect(code).toContain(JSON.stringify(JSON.stringify(push)))
  })

  it('publishes user-gui snapshots and ignores headless sessions', () => {
    const pushes: PresencePush[] = []
    setPresencePublisher((push) => pushes.push(push))
    publishPresence(session({ paused: true }), [{ displayName: 'agent-main' }])
    publishPresence(session({ kind: 'headless' }), [{ displayName: 'agent-main' }])
    expect(pushes).toEqual([
      { instanceId: 'inst-1', agents: [{ displayName: 'agent-main' }], paused: true },
    ])
  })

  it('does not publish before the Gateway installs a transport', () => {
    expect(() => publishPresence(session(), [])).not.toThrow()
  })
})
