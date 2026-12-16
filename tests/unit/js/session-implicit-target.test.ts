import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import type { CallerIdentity, InstanceRef } from '../../../runtime/core/sessions/types.js'

const main = (over: Partial<CallerIdentity> = {}): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-1',
  agentId: 'agent-main',
  role: 'main',
  ...over,
})
const other = (over: Partial<CallerIdentity> = {}): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-2',
  agentId: 'agent-other',
  role: 'main',
  ...over,
})

function setup(
  instances: InstanceRef[] = [
    { instanceId: 'inst-1', ready: true },
    { instanceId: 'inst-2', ready: true },
  ],
) {
  const state = { instances }
  const registry = new SessionRegistry(() => state.instances)
  return { registry, state }
}

describe('implicit session target resolution', () => {
  it('prefers the caller-owned session over an earlier same-host readable session', () => {
    const { registry } = setup()
    expect(registry.attach(other(), { instanceId: 'inst-1' }).ok).toBe(true)
    expect(registry.attach(main(), { instanceId: 'inst-2' }).ok).toBe(true)

    const r = registry.attach(main())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.session.id).toBe('user-gui:inst-2')
    expect(r.session.is_mine).toBe(true)
    expect(r.viewer ?? false).toBe(false)
  })

  it('prefers a registered viewer presence over another same-host readable session', () => {
    const { registry } = setup()
    expect(registry.attach(other(), { instanceId: 'inst-1' }).ok).toBe(true)
    expect(registry.attach(other(), { instanceId: 'inst-2' }).ok).toBe(true)
    expect(registry.attach(main(), { instanceId: 'inst-2' }).ok).toBe(true)

    const r = registry.attach(main())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.session.id).toBe('user-gui:inst-2')
    expect(r.viewer).toBe(true)
  })

  it('does not pick a viewer target implicitly while several instances are ready', () => {
    const { registry } = setup()
    expect(registry.attach(other(), { instanceId: 'inst-1' }).ok).toBe(true)

    const r = registry.attach(main())
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe('session_ambiguity')
  })

  it('does not claim a unique unowned record implicitly while several instances are ready', () => {
    const { registry } = setup()
    expect(registry.attach(other(), { instanceId: 'inst-1' }).ok).toBe(true)
    expect(registry.release(other(), 'user-gui:inst-1').ok).toBe(true)

    const r = registry.attach(main())
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe('session_ambiguity')
  })

  it('reports ambiguity when the caller implicitly matches several owned sessions', () => {
    const { registry } = setup()
    expect(registry.attach(main(), { instanceId: 'inst-1' }).ok).toBe(true)
    expect(registry.attach(main(), { instanceId: 'inst-2' }).ok).toBe(true)

    const r = registry.attach(main())
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe('session_ambiguity')
  })
})
