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
})
