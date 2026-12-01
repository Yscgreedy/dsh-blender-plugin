/**
 * #27 协作安全：human_modified 的粒度与「观察 / 实质修改」分类。
 *
 * 现场：人在 Blender 里只是切可见性、切视图层、换活动相机，整场景就被标成
 * human_modified，AI 的写门被频繁误拦。这里固定三条契约：
 *   1. 纯观察事件（kind=view）不进脏集合，也不阻断任何写；
 *   2. 脏集合按对象身份求交，集合成员关系两个方向都认（对象改动 vs 集合 scope、
 *      集合改动 vs 对象 scope），只有真的相交才拦；
 *   3. 拒绝回执必须点名冲突对象，人能看懂、AI 能照着 mark_read。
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

describe('human edit granularity', () => {
  it('ignores observation records so a view-only change never blocks a write', () => {
    const registry = attached()
    const recorded = registry.applyHumanEdits('inst-1', [
      { kind: 'view', name: 'Cube' },
      { kind: 'view', name: 'COL_A' },
    ])
    expect(recorded).toBe(0)
    expect(registry.authorizeWrite(caller, undefined, 'exclusive').ok).toBe(true)
    const view = registry.list()[0] as { humanModified: unknown }
    expect(view.humanModified).toBeNull()
  })

  it('blocks a collection write when the human changed a member object', () => {
    const registry = attached()
    registry.applyHumanEdits('inst-1', [
      { kind: 'object', name: 'Cube', revision: 2, collections: ['COL_A'] },
    ])
    const blocked = registry.authorizeWrite(caller, undefined, 'collection:COL_A')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.code).toBe('human_modified')
    expect(blocked.evidence.changed).toEqual([{ kind: 'object', name: 'Cube', revision: 2 }])
  })

  it('blocks an object write when the human changed a collection that contains it', () => {
    const registry = attached()
    registry.applyHumanEdits('inst-1', [
      { kind: 'collection', name: 'COL_A', revision: 4, objects: ['Cube', 'Sphere'] },
    ])
    const blocked = registry.authorizeWrite(caller, undefined, 'object:Cube')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.code).toBe('human_modified')
    // 同一个集合里没被改过的兄弟对象照写不误：脏集合是对象级，不是集合级。
    expect(registry.authorizeWrite(caller, undefined, 'object:Column_Other').ok).toBe(true)
    expect(registry.authorizeWrite(caller, undefined, 'collection:COL_B').ok).toBe(true)
  })

  it('matches a prefix write against the member objects of a changed collection', () => {
    const registry = attached()
    registry.applyHumanEdits('inst-1', [
      { kind: 'collection', name: 'COL_Lights', objects: ['LGT-Key', 'LGT-Fill'] },
    ])
    expect(registry.authorizeWrite(caller, undefined, 'prefix:LGT-').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'prefix:CAM-').ok).toBe(true)
  })

  it('names the conflicting objects in the refusal', () => {
    const registry = attached()
    registry.applyHumanEdits('inst-1', [
      { kind: 'object', name: 'Cube' },
      { kind: 'collection', name: 'COL_Lights', objects: ['LGT-Key'] },
    ])
    const blocked = registry.authorizeWrite(caller, undefined, 'exclusive')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.root_cause).toContain('Cube')
    expect(blocked.root_cause).toContain('COL_Lights')
    expect(blocked.fix).toContain('mark_read')
  })

  it('clears the member edits a re-read collection covers', () => {
    const registry = attached()
    registry.applyHumanEdits('inst-1', [{ kind: 'object', name: 'Cube', collections: ['COL_A'] }])
    expect(registry.authorizeWrite(caller, undefined, 'collection:COL_A').ok).toBe(false)
    const read = registry.markRead(caller, undefined, 'collection:COL_A')
    expect(read).toMatchObject({ ok: true, cleared: 1 })
    expect(registry.authorizeWrite(caller, undefined, 'collection:COL_A').ok).toBe(true)
  })

  it('keeps the known membership when a newer record omits it', () => {
    const registry = attached()
    registry.applyHumanEdits('inst-1', [
      { kind: 'object', name: 'Cube', revision: 1, collections: ['COL_A'] },
    ])
    // 3.3.1 之前的 addon 不带成员字段：新 revision 不能把已知的集合关系弄丢。
    registry.applyHumanEdits('inst-1', [{ kind: 'object', name: 'Cube', revision: 2 }])
    const blocked = registry.authorizeWrite(caller, undefined, 'collection:COL_A')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.evidence.changed).toEqual([{ kind: 'object', name: 'Cube', revision: 2 }])
  })
})
