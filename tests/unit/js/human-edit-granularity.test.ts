/**
 * #27 协作安全：human_modified 的粒度、观察态复核与「同一判定」。
 *
 * 现场：人在 Blender 里只是切可见性、切视图层、换活动相机，整场景就被标成
 * human_modified，AI 的写门被频繁误拦。这里固定四组契约：
 *   1. addon 报来的观察态由 host 的 `decideHumanEvent` 复核：证据里还有数据标志
 *      或是截断快照，就提升回数据改动（addon 标错也能还原）；
 *   2. 脏集合按对象身份求交，集合成员关系两个方向都认，只有真的相交才拦；
 *   3. 拒绝回执逐字点名冲突对象；
 *   4. 成员上限 addon / host 同源。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import { MAX_MEMBERS, decideHumanEvent } from '../../../runtime/core/sessions/human-edits.js'

const caller = { hostId: 'h', dshSessionId: 's', agentId: 'main', role: 'main' as const }

function attached() {
  const registry = new SessionRegistry(() => [{ instanceId: 'inst-1', ready: true }])
  const result = registry.attach(caller)
  if (!result.ok) throw new Error('attach failed')
  return registry
}

describe('human edit granularity', () => {
  it('promotes an observation back to a data edit when the facts still carry a data flag', () => {
    expect(
      decideHumanEvent('object', {
        kind: 'object',
        name: 'Cube',
        observed: true,
        evidence: { decision: 'view', data_flags: ['is_updated_transform'], view_signals: [] },
      }),
    ).toEqual({ bucket: 'edit', reason: 'promoted:is_updated_transform' })
  })

  it('keeps a clean observation out of the dirty set and an agent-window record non-blocking', () => {
    expect(
      decideHumanEvent('object', {
        kind: 'object',
        name: 'Cube',
        observed: true,
        evidence: { decision: 'view', data_flags: [], view_signals: ['hide_render'] },
      }),
    ).toEqual({ bucket: 'observed', reason: 'view' })
    expect(
      decideHumanEvent('object', {
        kind: 'object',
        name: 'Cube',
        origin: 'agent_window',
        evidence: { decision: 'data', data_flags: ['is_updated_geometry'] },
      }),
    ).toEqual({ bucket: 'observed', reason: 'agent_window' })
    expect(
      decideHumanEvent('object', {
        kind: 'object',
        name: 'Cube',
        evidence: { decision: 'data', degraded: 'coverage_truncated', data_flags: [] },
      }),
    ).toEqual({ bucket: 'edit', reason: 'degraded:coverage_truncated' })
    expect(decideHumanEvent('scene', { kind: 'scene', name: 'x' })).toEqual({
      bucket: 'ignore',
      reason: 'unknown_kind',
    })
    expect(decideHumanEvent('object', { kind: 'object', name: 'Cube' })).toEqual({
      bucket: 'edit',
      reason: 'unverified',
    })
  })

  it('records the promoted observation as a blocking edit through the registry', () => {
    const registry = attached()
    const recorded = registry.applyHumanEdits('inst-1', [
      {
        kind: 'object',
        name: 'Cube',
        observed: true,
        evidence: { decision: 'view', data_flags: ['is_updated_geometry'], view_signals: [] },
      },
    ])
    expect(recorded).toBe(1)
    const blocked = registry.authorizeWrite(caller, undefined, 'object:Cube')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.code).toBe('human_modified')
  })

  it('keeps an agent-window record visible but non-blocking', () => {
    const registry = attached()
    const recorded = registry.applyHumanEdits('inst-1', [
      {
        kind: 'object',
        name: 'Cube',
        revision: 1,
        origin: 'agent_window',
        approximate: true,
        evidence: { decision: 'data', data_flags: ['is_updated_geometry'] },
      },
    ])
    expect(recorded).toBe(0)
    expect(registry.authorizeWrite(caller, undefined, 'object:Cube').ok).toBe(true)
    const view = registry.list()[0] as { humanObserved: Record<string, unknown> }
    expect(view.humanObserved).toMatchObject({
      count: 1,
      items: [{ kind: 'object', name: 'Cube', reason: 'agent_window' }],
    })
  })

  it('ignores observation records so a view-only change never blocks a write', () => {
    const registry = attached()
    const recorded = registry.applyHumanEdits('inst-1', [
      {
        kind: 'object',
        name: 'Cube',
        observed: true,
        evidence: { decision: 'view', view_signals: ['hide_render'] },
      },
      {
        kind: 'collection',
        name: 'COL_A',
        observed: true,
        evidence: { decision: 'view', view_signals: ['hide_viewport'] },
      },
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

  it('names every conflicting object, character for character', () => {
    const registry = attached()
    registry.applyHumanEdits('inst-1', [
      { kind: 'object', name: 'Cube' },
      { kind: 'collection', name: 'COL_Lights', objects: ['LGT-Key'] },
    ])
    // 验收 2 的对照：人改了 Cube / COL_Lights，AI 写无关的 B 不拦……
    expect(registry.authorizeWrite(caller, undefined, 'prefix:Column_').ok).toBe(true)
    expect(registry.authorizeWrite(caller, undefined, 'object:Camera_Main').ok).toBe(true)
    // ……写 A 时准确拦截，并把冲突对象逐字写进回执。
    const blocked = registry.authorizeWrite(caller, undefined, 'prefix:LGT-')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.root_cause).toBe(
      'the human changed objects covered by this write scope: collection:COL_Lights',
    )
    const wide = registry.authorizeWrite(caller, undefined, 'exclusive')
    expect(wide.ok).toBe(false)
    if (wide.ok) return
    expect(wide.root_cause).toBe(
      'the human changed objects covered by this write scope: collection:COL_Lights, object:Cube',
    )
    expect(wide.evidence.changed).toEqual([
      { kind: 'collection', name: 'COL_Lights', revision: 1 },
      { kind: 'object', name: 'Cube', revision: 1 },
    ])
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
    // 旧 addon 不带成员字段：新 revision 不能把已知的集合关系弄丢。
    registry.applyHumanEdits('inst-1', [{ kind: 'object', name: 'Cube', revision: 2 }])
    const blocked = registry.authorizeWrite(caller, undefined, 'collection:COL_A')
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.evidence.changed).toEqual([{ kind: 'object', name: 'Cube', revision: 2 }])
  })

  it('caps membership at the same limit the add-on uses', () => {
    const protocol = readFileSync('extension/dsh_blender_bridge/protocol.py', 'utf8')
    const declared = /HUMAN_EDIT_MEMBER_LIMIT\s*=\s*(\d+)/.exec(protocol)
    expect(declared).not.toBeNull()
    expect(MAX_MEMBERS).toBe(Number(declared![1]))
  })
})
