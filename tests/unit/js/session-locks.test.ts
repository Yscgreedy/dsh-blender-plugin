/**
 * #27 协作安全：对象 / 集合级协作锁。
 *
 * 「人在精修 A 部件，AI 安全改 B/C」：人类把 A 声明成锁之后，AI 对 A 的写直接
 * 拒绝（human_locked，回执点名被锁对象），对 B/C 的写照常放行。锁是**显式声明**，
 * mark_read 不会替人类拆锁 —— 只有 unlock（或人类解除）才会。
 */
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'

const caller = { hostId: 'h', dshSessionId: 's', agentId: 'main', role: 'main' as const }

function attached() {
  const registry = new SessionRegistry(() => [{ instanceId: 'inst-1', ready: true }])
  const result = registry.attach(caller)
  if (!result.ok) throw new Error('attach failed')
  return registry
}

describe('collaboration locks', () => {
  it('refuses a write to a locked object and names it', () => {
    const registry = attached()
    const locked = registry.lock(caller, undefined, 'object:Cube', 'human refining the cube')
    expect(locked.ok).toBe(true)
    if (!locked.ok) return
    expect(locked.locked).toEqual([
      { kind: 'object', name: 'Cube', at: expect.any(Number), note: 'human refining the cube' },
    ])
    const blocked = registry.authorizeWrite(caller, undefined, 'object:Cube')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.code).toBe('human_locked')
    expect(blocked.stage).toBe('session')
    expect(blocked.evidence.locked).toEqual([{ kind: 'object', name: 'Cube' }])
    expect(blocked.fix).toContain('unlock')
  })

  it('leaves the other parts writable while one object is locked', () => {
    const registry = attached()
    expect(registry.lock(caller, undefined, 'object:Cube').ok).toBe(true)
    expect(registry.authorizeWrite(caller, undefined, 'object:Sphere').ok).toBe(true)
    expect(registry.authorizeWrite(caller, undefined, 'collection:COL_B').ok).toBe(true)
    expect(registry.authorizeWrite(caller, undefined, 'object:Column_Main').ok).toBe(true)
  })

  it('refuses an exclusive write while any object is locked', () => {
    const registry = attached()
    registry.lock(caller, undefined, 'object:Cube')
    const blocked = registry.authorizeWrite(caller, undefined, 'exclusive')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.code).toBe('human_locked')
    expect(blocked.root_cause).toContain('Cube')
  })

  it('matches a prefix write against a locked object name', () => {
    const registry = attached()
    registry.lock(caller, undefined, 'object:LGT-Key')
    expect(registry.authorizeWrite(caller, undefined, 'prefix:LGT-').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'prefix:CAM-').ok).toBe(true)
  })

  it('blocks a locked collection and the members it is known to hold', () => {
    const registry = attached()
    // 成员关系来自人类改动的记录（addon 报的 users_collection），Gateway 不自造场景结构。
    registry.applyHumanEdits('inst-1', [{ kind: 'object', name: 'Cube', collections: ['COL_A'] }])
    expect(registry.lock(caller, undefined, 'collection:COL_A').ok).toBe(true)
    expect(registry.authorizeWrite(caller, undefined, 'collection:COL_A').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'object:Cube').ok).toBe(false)
    // 成员未知的对象不因为一把集合锁被误拦。
    expect(registry.authorizeWrite(caller, undefined, 'object:Sphere').ok).toBe(true)
  })

  it('releases a lock with unlock and lists what is left', () => {
    const registry = attached()
    registry.lock(caller, undefined, 'object:Cube')
    registry.lock(caller, undefined, 'collection:COL_A')
    expect(registry.locks(caller, undefined).ok).toBe(true)
    const listed = registry.locks(caller, undefined)
    if (!listed.ok) return
    expect(listed.locked.map((lock) => lock.kind + ':' + lock.name)).toEqual([
      'object:Cube',
      'collection:COL_A',
    ])
    const released = registry.unlock(caller, undefined, 'object:Cube')
    expect(released.ok).toBe(true)
    if (!released.ok) return
    expect(released.released).toBe(1)
    expect(released.locked.map((lock) => lock.name)).toEqual(['COL_A'])
    expect(registry.authorizeWrite(caller, undefined, 'object:Cube').ok).toBe(true)
  })

  it('does not let mark_read remove a human lock', () => {
    const registry = attached()
    registry.lock(caller, undefined, 'object:Cube')
    registry.markRead(caller, undefined, 'object:Cube')
    expect(registry.authorizeWrite(caller, undefined, 'object:Cube').ok).toBe(false)
  })

  it('refuses scopes a lock cannot express', () => {
    const registry = attached()
    for (const scope of ['exclusive', 'aspect:world', 'frames:1-10', 'prefix:LGT-']) {
      const refused = registry.lock(caller, undefined, scope)
      expect(refused.ok).toBe(false)
      if (refused.ok) continue
      expect(refused.code).toBe('invalid_params')
    }
    expect(registry.locks(caller, undefined)).toMatchObject({ ok: true, locked: [] })
  })

  it('drops locks when the owner releases the session', () => {
    const registry = attached()
    registry.lock(caller, undefined, 'object:Cube')
    expect(registry.release(caller, undefined, { force: true }).ok).toBe(true)
    expect(registry.attach(caller).ok).toBe(true)
    const listed = registry.locks(caller, undefined)
    if (!listed.ok) throw new Error('locks failed')
    expect(listed.locked).toEqual([])
    expect(registry.authorizeWrite(caller, undefined, 'object:Cube').ok).toBe(true)
  })

  it('exposes the locks in the session view without scene data', () => {
    const registry = attached()
    registry.lock(caller, undefined, 'object:Cube')
    const view = registry.list()[0] as { humanLocked: Record<string, unknown> }
    expect(view.humanLocked.objects).toEqual([{ name: 'Cube', note: null }])
    expect(JSON.stringify(view)).not.toContain('scene')
  })

  it('keeps view-only activity from locking anything', () => {
    const registry = attached()
    registry.applyHumanEdits('inst-1', [{ kind: 'view', name: 'Cube' }])
    expect(registry.authorizeWrite(caller, undefined, 'object:Cube').ok).toBe(true)
  })
})
