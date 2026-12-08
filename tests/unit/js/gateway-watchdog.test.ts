import { afterEach, describe, expect, it, vi } from 'vitest'
import { startGatewayWatchdog } from '../../../src/host/backend/watchdog'
import { closedPort } from '../../helpers/fake-backend.mjs'

describe('shared Gateway watchdog', () => {
  const disposers: Array<() => void> = []

  afterEach(() => {
    while (disposers.length) disposers.pop()?.()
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
