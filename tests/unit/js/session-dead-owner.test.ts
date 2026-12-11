import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import { hostPidDead, ownerStale } from '../../../runtime/core/sessions/types.js'

async function deadPid(): Promise<number> {
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    const pid = child.pid as number
    child.on('exit', () => setTimeout(() => resolve(pid), 150))
  })
}

describe('dead-PID GUI session owner reclamation', () => {
  it('detects a dead host-pid and keeps live/unknown hostIds conservative', async () => {
    const dead = await deadPid()
    expect(hostPidDead('host-pid-' + String(dead))).toBe(true)
    expect(hostPidDead('plugin-pid-' + String(dead))).toBe(true)
    expect(hostPidDead('host-pid-' + String(process.pid))).toBe(false)
    expect(hostPidDead('dshblendertest-acp')).toBe(false)
    expect(hostPidDead('')).toBe(false)
  })

  it('marks ownerStale true for a dead-PID owner even before 30 min TTL', async () => {
    const dead = await deadPid()
    const now = Date.now()
    expect(
      ownerStale(
        {
          hostId: 'host-pid-' + String(dead),
          dshSessionId: 'dead-sess',
          agentId: 'main',
          role: 'main',
          claimedAt: now,
          heartbeatAt: now,
        },
        now,
      ),
    ).toBe(true)
  })

  it('allows a new session on another hostId to attach when previous owner PID is dead', async () => {
    const dead = await deadPid()
    const reg = new SessionRegistry(() => [{ instanceId: 'inst-1', ready: true }])

    const oldCaller = {
      hostId: 'host-pid-' + String(dead),
      dshSessionId: 'old-sess',
      agentId: 'main',
      role: 'main' as const,
    }
    const first = reg.attach(oldCaller, { instanceId: 'inst-1', kind: 'user-gui' })
    expect(first.ok).toBe(true)

    const newCaller = {
      hostId: 'host-pid-' + String(process.pid),
      dshSessionId: 'new-sess',
      agentId: 'main',
      role: 'main' as const,
    }
    const second = reg.attach(newCaller, { instanceId: 'inst-1', kind: 'user-gui' })
    expect(second.ok).toBe(true)
  })
})
