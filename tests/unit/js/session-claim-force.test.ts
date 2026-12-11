/**
 * #87 claim(force=true) must take over a GUI session from a previous ACP round.
 *
 * Field (Case 02 / 07): the previous DSH ACP session had ended but its owner
 * heartbeat was still inside the 30 min main window, so every write of the new
 * round answered `session_in_use` (is_mine=false). `claim(force=true)` did not
 * move ownership — the only escape was `release(session_id=..., force=true)`
 * and then claim again, which left the window unowned whenever the release was
 * skipped or mistyped.
 *
 * The door is the one release(force) already had: a same-host **main** agent may
 * take the live window over. Subagents and other hosts keep the refusal.
 */
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import type { CallerIdentity, InstanceRef } from '../../../runtime/core/sessions/types.js'
import { runWithCaller } from '../../../runtime/http/caller.js'
import { dispatchSessionAction } from '../../../runtime/http/routes/session/api.js'

const SESSION_ID = 'user-gui:inst-1'

const main = (dshSessionId: string): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId,
  agentId: 'agent-' + dshSessionId,
  role: 'main',
})

const subagent = (dshSessionId: string): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId,
  agentId: 'sub-' + dshSessionId,
  parentAgentId: 'agent-' + dshSessionId,
  role: 'subagent',
})

function setup(instances: InstanceRef[] = [{ instanceId: 'inst-1', ready: true }]) {
  const state = { instances }
  const registry = new SessionRegistry(() => state.instances)
  return { registry, state }
}

function ownerSessionId(session: Record<string, unknown>): string {
  const owner = session.owner
  if (!owner || typeof owner !== 'object') return ''
  return String((owner as Record<string, unknown>).dshSessionId || '')
}

/** Round 1 claims the GUI; round 2 is a different ended ACP conversation. */
function twoRounds() {
  const { registry } = setup()
  const first = registry.attach(main('dsh-1'))
  expect(first.ok).toBe(true)
  return { registry, second: main('dsh-2') }
}

describe('#87 claim(force=true) takes over the GUI ownership', () => {
  it('moves ownership to a same-host main agent whose predecessor is still fresh', () => {
    const { registry, second } = twoRounds()

    const claimed = registry.claim(second, { force: true })
    expect(claimed.ok).toBe(true)
    if (!claimed.ok) return
    expect(claimed.session.id).toBe(SESSION_ID)
    expect(claimed.session.is_mine).toBe(true)
    expect(ownerSessionId(claimed.session)).toBe('dsh-2')
    // Not a viewer any more: the receipt must not keep the read-only note.
    expect(claimed.viewer ?? false).toBe(false)
  })

  it('lets the new owner write without a release round-trip', () => {
    const { registry, second } = twoRounds()
    expect(registry.claim(second, { force: true }).ok).toBe(true)

    const write = registry.authorizeWrite(second, SESSION_ID, ['exclusive'])
    expect(write.ok).toBe(true)
    if (!write.ok) return
    expect(write.mode).toBe('main')
  })

  it('keeps claim without force read-only for a foreign owner (no silent steal)', () => {
    const { registry, second } = twoRounds()

    const claimed = registry.claim(second)
    expect(claimed.ok).toBe(true)
    if (!claimed.ok) return
    expect(claimed.viewer).toBe(true)
    expect(claimed.session.is_mine).toBe(false)
    expect(ownerSessionId(claimed.session)).toBe('dsh-1')
  })

  it('refuses a force claim from a subagent', () => {
    const { registry } = setup()
    expect(registry.attach(main('dsh-1')).ok).toBe(true)

    const claimed = registry.claim(subagent('dsh-2'), { force: true })
    expect(claimed.ok).toBe(true)
    if (!claimed.ok) return
    expect(claimed.viewer).toBe(true)
    expect(ownerSessionId(claimed.session)).toBe('dsh-1')
  })

  it('refuses a force claim from a main agent on another host', () => {
    const { registry } = setup()
    expect(registry.attach(main('dsh-1')).ok).toBe(true)

    const elsewhere: CallerIdentity = { ...main('dsh-2'), hostId: 'host-b' }
    const claimed = registry.claim(elsewhere, { force: true })
    expect(claimed.ok).toBe(false)
    if (claimed.ok) return
    expect(claimed.code).toBe('session_in_use')
  })

  it('drops the previous owner presence and grants on takeover', () => {
    const { registry, second } = twoRounds()
    const session = registry.getSession(SESSION_ID)
    expect(session).not.toBeNull()
    if (!session) return
    const granted = registry.grant(main('dsh-1'), SESSION_ID, ['collection:COL_A'])
    expect(granted.ok).toBe(true)

    expect(registry.claim(second, { force: true }).ok).toBe(true)

    const after = registry.getSession(SESSION_ID)
    expect(after).not.toBeNull()
    expect(after?.grants.size).toBe(0)
    expect([...(after?.agents.keys() || [])]).toEqual([expect.stringContaining('dsh-2')])
  })

  it('honours force on the HTTP action the tool layer actually posts', async () => {
    const { registry } = setup()
    expect(registry.attach(main('dsh-1')).ok).toBe(true)

    const res = await runWithCaller(main('dsh-2'), () =>
      dispatchSessionAction(registry, 'claim', { action: 'claim', force: true }),
    )
    expect(res.status).toBe(200)
    const session = res.body.session as Record<string, unknown>
    expect(session.is_mine).toBe(true)
    expect(ownerSessionId(session)).toBe('dsh-2')
  })

  it('accepts the string form of force too', async () => {
    const { registry } = setup()
    expect(registry.attach(main('dsh-1')).ok).toBe(true)

    const res = await runWithCaller(main('dsh-2'), () =>
      dispatchSessionAction(registry, 'claim', { action: 'claim', force: 'true' }),
    )
    expect(res.status).toBe(200)
    expect((res.body.session as Record<string, unknown>).is_mine).toBe(true)
  })

  it('claimChecked keeps the live-ping path and still transfers ownership', async () => {
    const { registry } = setup()
    expect(registry.attach(main('dsh-1')).ok).toBe(true)

    const claimed = await registry.claimChecked(main('dsh-2'), { force: true })
    expect(claimed.ok).toBe(true)
    if (!claimed.ok) return
    expect(claimed.session.is_mine).toBe(true)
    expect(ownerSessionId(claimed.session)).toBe('dsh-2')
  })
})
