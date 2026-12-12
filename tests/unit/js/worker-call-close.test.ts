/**
 * #100 — workerCall must fail fast when the worker socket closes before replying,
 * and the lease token / scope-grant id must come from node:crypto, not Math.random.
 *
 * Field: a worker that died between `connect()` and its reply left the caller
 * waiting for the whole request timeout (up to 120 s). The socket's `end`/`close`
 * is the only signal that no answer is coming, so it has to settle the call at
 * once instead of letting the timer run out.
 *
 * The same test also pins the two identifiers: a 8-char Math.random slice is
 * both predictable and short, so it is locked to 16 random bytes (32 hex).
 */
import { afterEach, describe, expect, it } from 'vitest'
import net from 'node:net'
import { readFileSync } from 'node:fs'
import { workerCall } from '../../../runtime/execution/workers/api.js'
import type { WorkerRecord } from '../../../runtime/execution/workers/api.js'
import { LEASE, leaseAcquire } from '../../../runtime/http/lease.js'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import type { CallerIdentity } from '../../../runtime/core/sessions/types.js'

const servers: net.Server[] = []
const peers: net.Socket[] = []

function listen(onConn: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer((socket) => {
    // The fake peer is deliberately hostile: a reset must not crash the test run.
    socket.on('error', () => {
      /* the client side of the pair is the one under test */
    })
    peers.push(socket)
    onConn(socket)
  })
  server.on('error', () => {
    /* closed in afterEach */
  })
  servers.push(server)
  return new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    })
  })
}

function workerAt(port: number): WorkerRecord {
  return { port } as unknown as WorkerRecord
}

async function expectFastReject(port: number): Promise<Error> {
  const started = Date.now()
  let caught: Error | null = null
  try {
    await workerCall(workerAt(port), { op: 'ping' }, 10_000)
  } catch (e) {
    caught = e instanceof Error ? e : new Error(String(e))
  }
  const elapsed = Date.now() - started
  expect(caught).not.toBeNull()
  // The 10 s request timeout is the bug: a closed socket must not wait for it.
  expect(elapsed).toBeLessThan(500)
  return caught as Error
}

afterEach(async () => {
  LEASE.holder = null
  LEASE.token = null
  LEASE.acquiredAt = null
  LEASE.expiresAt = null
  LEASE.renewals = 0
  LEASE.scope = null
  for (const peer of peers.splice(0)) peer.destroy()
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

describe('#100 workerCall fails fast when the worker socket closes early', () => {
  it('rejects immediately when the peer ends the connection before a response', async () => {
    const port = await listen((socket) => socket.end())
    const err = await expectFastReject(port)
    expect(err.message).toContain('worker connection closed before response')
  })

  it('rejects immediately when the peer destroys the connection before a response', async () => {
    const port = await listen((socket) => socket.destroy())
    await expectFastReject(port)
  })
})

describe('#100 lease token and grant id come from node:crypto', () => {
  it('issues a 32-hex lease token', () => {
    const granted = leaseAcquire('plugin-a', null, false) as any
    expect(granted.granted).toBe(true)
    expect(LEASE.token).toMatch(/^lk_[0-9a-f]{32}$/)
  })

  it('issues a 32-hex scope grant id', () => {
    const registry = new SessionRegistry(() => [{ instanceId: 'inst-1', ready: true }])
    const main: CallerIdentity = {
      hostId: 'host-a',
      dshSessionId: 'dsh-1',
      agentId: 'agent-1',
      role: 'main',
    }
    expect(registry.attach(main).ok).toBe(true)
    const granted = registry.grant(main, 'user-gui:inst-1', ['collection:COL_A'])
    expect(granted.ok).toBe(true)
    if (!granted.ok) return
    expect(granted.grant.id).toMatch(/^grant_[0-9a-f]{32}$/)
  })

  it('keeps Math.random out of the three touched modules', () => {
    const files = [
      '../../../runtime/execution/workers/api.ts',
      '../../../runtime/http/lease.ts',
      '../../../runtime/core/sessions/grant-ops.ts',
    ]
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      expect(source.includes('Math.random')).toBe(false)
    }
  })
})
