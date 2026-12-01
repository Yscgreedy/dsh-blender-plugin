/**
 * Issue #34: aspect 白名单强枚举 + datablock 级写后审计（单一可测表）。
 *
 * 三条验收在代码层的锚点：
 *  1) 非法 aspect 名 / 未知 kind / 坏 frames 区间都是 invalid_params，不再被静默丢弃后
 *     回退成 exclusive（旧行为：解析失败 → 空列表 → 写门补 exclusive，等于扩权）。
 *  2) 打光/材质子代理持有 aspect:lights / aspect:materials 时可以用 blender_py：
 *     写门放行，写后由 datablock 表判定越界，而不是一刀切拒绝。
 *  3) 越界原因精确到对象名与 datablock 路径（lights:Sun / materials:M_Metal / scene.render）。
 *
 * 表只有一份：ASPECTS 同时驱动 aspect 名校验（互斥判定用的名字空间）与
 * auditAspectDatablocks 的覆盖判定；Python 侧拿的是由它派生的那份数据。
 */
import { describe, expect, it } from 'vitest'
import {
  ASPECTS,
  ASPECT_NAMES,
  aspectAuditTable,
  aspectSpec,
  parseScope,
  parseScopeTokens,
  parseScopes,
  scopeCoversObject,
} from '../../../runtime/core/sessions/scopes.js'
import {
  auditAspectDatablocks,
  datablockPathKind,
} from '../../../runtime/core/sessions/aspect-audit.js'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import type { CallerIdentity, InstanceRef } from '../../../runtime/core/sessions/types.js'

const aspect = (value: string) => ({ kind: 'aspect' as const, value })

const main = (over: Partial<CallerIdentity> = {}): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-main',
  agentId: 'lead',
  role: 'main',
  ...over,
})
const child = (agentId: string): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-child-' + agentId,
  agentId,
  parentAgentId: 'lead',
  role: 'subagent',
})

function owned(instances: InstanceRef[] = [{ instanceId: 'inst-1', ready: true }]) {
  const state = { instances }
  const registry = new SessionRegistry(() => state.instances)
  const ok = registry.attach(main())
  expect(ok.ok).toBe(true)
  if (!ok.ok) throw new Error('attach failed')
  return { registry, sessionId: String(ok.session.id) }
}

describe('aspect table: one testable source of truth', () => {
  it('publishes the seven documented aspects with datablock and object surfaces', () => {
    expect([...ASPECT_NAMES].sort()).toEqual([
      'camera',
      'compositor',
      'lights',
      'materials',
      'render',
      'scene_settings',
      'world',
    ])
    for (const spec of ASPECTS) {
      expect(spec.datablocks.length, spec.name).toBeGreaterThan(0)
      expect(spec.summary.length, spec.name).toBeGreaterThan(0)
    }
    // 表里写的就是审计认的：新增面只改这一处。
    expect(aspectSpec('lights')!.datablocks).toContain('lights')
    expect(aspectSpec('materials')!.datablocks).toContain('materials')
    expect(aspectSpec('compositor')!.datablocks).toContain('scene.node_tree')
    expect(aspectSpec('scene_settings')!.datablocks).toContain('scene.unit_settings')
    // 灯光/机位面同时拥有对应类型的对象（新增灯/机位不算越界），网格不在任何面内。
    expect(aspectSpec('lights')!.objectTypes).toContain('LIGHT')
    expect(aspectSpec('camera')!.objectTypes).toContain('CAMERA')
    expect(aspectSpec('materials')!.objectTypes).toEqual([])
    for (const spec of ASPECTS) expect(spec.objectTypes).not.toContain('MESH')
    expect(aspectSpec('light')).toBeNull()
    expect(aspectSpec('')).toBeNull()
  })

  it('projects the same table for the Python probe (no second membership copy)', () => {
    const table = aspectAuditTable()
    expect(Object.keys(table).sort()).toEqual([...ASPECT_NAMES].sort())
    expect(table.lights).toEqual({ datablocks: ['lights'], objects: ['LIGHT'] })
    expect(table.materials.datablocks).toEqual(['materials'])
    expect(table.materials.objects).toEqual([])
    expect(table.scene_settings.datablocks).toContain('scene.unit_settings')
  })
})

describe('parseScope: aspect is a closed enum', () => {
  it('accepts exactly the seven names', () => {
    for (const value of ASPECT_NAMES) {
      expect(parseScope('aspect:' + value)).toEqual({ kind: 'aspect', value })
    }
  })

  it('rejects misspellings and unknown names instead of inventing a private surface', () => {
    for (const bad of [
      'aspect:light',
      'aspect:Light',
      'aspect:World',
      'aspect:material',
      'aspect:materials2',
      'aspect:scene-settings',
      'aspect:sceneSettings',
      'aspect:compositing',
      'aspect:',
      'aspect:   ',
    ]) {
      expect(parseScope(bad), bad).toBeNull()
    }
    expect(parseScope({ kind: 'aspect', value: 'light' })).toBeNull()
    expect(parseScope({ kind: 'aspect', value: 'lights' })).toEqual({
      kind: 'aspect',
      value: 'lights',
    })
  })
})

describe('parseScopeTokens: the authoritative (fail-closed) parse', () => {
  it('returns the valid scopes and every token it refused', () => {
    const parsed = parseScopeTokens('aspect:light, vertex:Cube, frames:9-3, prefix:LGT-')
    expect(parsed.scopes).toEqual([{ kind: 'prefix', value: 'LGT-' }])
    expect(parsed.invalid).toEqual(['aspect:light', 'vertex:Cube', 'frames:9-3'])
    expect(parseScopeTokens(undefined)).toEqual({ scopes: [], invalid: [] })
    expect(parseScopeTokens('')).toEqual({ scopes: [], invalid: [] })
    expect(parseScopeTokens(['aspect:lights', 'aspect:light'])).toEqual({
      scopes: [{ kind: 'aspect', value: 'lights' }],
      invalid: ['aspect:light'],
    })
    // Empty items in a comma list are not declarations, not errors.
    expect(parseScopeTokens('prefix:A,, aspect:lights')).toEqual({
      scopes: [
        { kind: 'prefix', value: 'A' },
        { kind: 'aspect', value: 'lights' },
      ],
      invalid: [],
    })
    // parseScopes stays the lenient, echo-only view of the same grammar.
    expect(parseScopes('aspect:lights, aspect:light')).toEqual([
      { kind: 'aspect', value: 'lights' },
    ])
  })
})

describe('write gate: invalid declarations refuse, never widen to exclusive', () => {
  it('refuses a typo and an unknown kind with invalid_params + the enum', () => {
    const { registry, sessionId } = owned()
    for (const bad of ['aspect:light', 'vertex:Cube', 'frames:9-3']) {
      const denied = registry.authorizeWrite(main(), sessionId, bad)
      expect(denied.ok, bad).toBe(false)
      if (denied.ok) return
      expect(denied.code).toBe('invalid_params')
      const evidence = denied.evidence as Record<string, unknown>
      expect(evidence.invalid).toEqual([bad])
      expect(evidence.valid_kinds).toEqual([
        'exclusive',
        'collection',
        'prefix',
        'object',
        'aspect',
        'frames',
      ])
      expect(evidence.valid_aspects).toEqual([...ASPECT_NAMES])
      expect(denied.fix).toContain('aspect:lights')
      expect(denied.fix).toContain('materials')
    }
    // A typo among valid scopes refuses the whole declaration (no partial grant).
    const mixed = registry.authorizeWrite(main(), sessionId, 'prefix:LGT-, aspect:light')
    expect(mixed.ok).toBe(false)
    if (!mixed.ok) expect(mixed.evidence).toMatchObject({ invalid: ['aspect:light'] })
  })

  it('refuses a bad aspect on a grant instead of granting nothing silently', () => {
    const { registry, sessionId } = owned()
    const denied = registry.grant(main(), sessionId, 'aspect:light', child('lighter'))
    expect(denied.ok).toBe(false)
    if (denied.ok) return
    expect(denied.code).toBe('invalid_params')
    expect((denied.evidence as Record<string, unknown>).invalid).toEqual(['aspect:light'])
  })

  it('keeps the documented default: no declaration is exclusive (not an error)', () => {
    const { registry, sessionId } = owned()
    const allow = registry.authorizeWrite(main(), sessionId, undefined)
    expect(allow.ok).toBe(true)
    expect(registry.authorizeWrite(main(), sessionId, []).ok).toBe(true)
  })
})

describe('blender_py: aspect is authorized, frames stays static-op only', () => {
  it('lets a grant holder run python under aspect:lights', () => {
    const { registry, sessionId } = owned()
    expect(registry.grant(main(), sessionId, 'aspect:lights', child('lighter')).ok).toBe(true)
    const ok = registry.authorizeWrite(child('lighter'), sessionId, 'aspect:lights', { py: true })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.mode).toBe('grant')
    // A mixed declaration works when the grant covers every part of it.
    expect(
      registry.grant(main(), sessionId, 'aspect:lights, prefix:LGT-', child('lighter')).ok,
    ).toBe(true)
    const mixed = registry.authorizeWrite(
      child('lighter'),
      sessionId,
      'aspect:lights, prefix:LGT-',
      { py: true },
    )
    expect(mixed.ok).toBe(true)
  })

  it('still refuses frames for python, with the static-op explanation', () => {
    const { registry, sessionId } = owned()
    const denied = registry.authorizeWrite(main(), sessionId, 'frames:1-48', { py: true })
    expect(denied.ok).toBe(false)
    if (denied.ok) return
    expect(denied.code).toBe('invalid_params')
    expect(denied.fix).toContain('static-op')
    const evidence = denied.evidence as Record<string, unknown>
    expect(evidence.offending).toEqual([{ kind: 'frames', value: '1-48' }])
  })

  it('does not let a python write borrow an aspect the grant does not cover', () => {
    const { registry, sessionId } = owned()
    expect(registry.grant(main(), sessionId, 'aspect:lights', child('lighter')).ok).toBe(true)
    const denied = registry.authorizeWrite(child('lighter'), sessionId, 'aspect:materials', {
      py: true,
    })
    expect(denied.ok).toBe(false)
    if (denied.ok) return
    // Failure-code口径不变（子代理 + owner 是别人 → session_in_use）；关键是它明确
    // 要的是 aspect:materials，不会拿 aspect:lights 的 grant 冒充覆盖。
    expect((denied.evidence as Record<string, unknown>).required_scope).toEqual([
      { kind: 'aspect', value: 'materials' },
    ])
  })
})

describe('py-lock: aspect py and prefix static writes coexist; py-py stays serial', () => {
  it('lets an aspect py lock and a prefix static write run together', async () => {
    const { registry, sessionId } = owned()
    expect(registry.grant(main(), sessionId, 'prefix:Lamp', child('modeller')).ok).toBe(true)
    expect(registry.grant(main(), sessionId, 'aspect:lights', child('lighter')).ok).toBe(true)
    const held = await registry.beginPy(child('lighter'), sessionId, 0, ['aspect:lights'])
    expect(held.ok).toBe(true)
    // A static-op write by another holder is not blocked by the Python lock.
    expect(registry.authorizeWrite(child('modeller'), sessionId, 'prefix:Lamp').ok).toBe(true)
    // Python is still serial per session.
    const blocked = await registry.beginPy(child('modeller'), sessionId, 0, ['prefix:Lamp'])
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe('py_busy')
    expect(registry.endPy(child('lighter'), sessionId).ok).toBe(true)
    expect((await registry.beginPy(child('modeller'), sessionId, 0, ['prefix:Lamp'])).ok).toBe(true)
    expect(registry.endPy(child('modeller'), sessionId).ok).toBe(true)
  })
})

describe('scopeCoversObject: aspect owns its datablocks and its object types', () => {
  it('covers light/camera objects only for the matching aspect', () => {
    expect(scopeCoversObject(aspect('lights'), 'LGT-Key', [], 'LIGHT')).toBe(true)
    expect(scopeCoversObject(aspect('lights'), 'Chair', [], 'MESH')).toBe(false)
    expect(scopeCoversObject(aspect('lights'), 'Cam', [], 'CAMERA')).toBe(false)
    expect(scopeCoversObject(aspect('camera'), 'Cam', [], 'CAMERA')).toBe(true)
    expect(scopeCoversObject(aspect('materials'), 'M_A', [], 'LIGHT')).toBe(false)
    // Without an object type the aspect cannot claim an object (conservative).
    expect(scopeCoversObject(aspect('lights'), 'LGT-Key')).toBe(false)
    expect(scopeCoversObject(aspect('world'), 'World', [], 'EMPTY')).toBe(false)
    // Object identity kinds are unaffected by the type.
    expect(scopeCoversObject({ kind: 'exclusive' }, 'Anything', [], 'MESH')).toBe(true)
    expect(scopeCoversObject({ kind: 'prefix', value: 'LGT-' }, 'LGT-Key', [], 'MESH')).toBe(true)
  })
})

describe('auditAspectDatablocks: precise datablock-level reasons', () => {
  it('maps a path to its datablock kind', () => {
    expect(datablockPathKind('lights:Sun')).toBe('lights')
    expect(datablockPathKind('materials:M_Metal.001')).toBe('materials')
    expect(datablockPathKind('scene.render')).toBe('scene.render')
    expect(datablockPathKind('scene.unit_settings')).toBe('scene.unit_settings')
  })

  it('is informational when no aspect is declared (object scopes keep working)', () => {
    const audit = auditAspectDatablocks(['materials:M_A'], parseScopes('prefix:CHAIR_'))
    expect(audit.changed).toEqual(['materials:M_A'])
    expect(audit.violations).toEqual([])
  })

  it('accepts every datablock the declared aspect owns', () => {
    expect(
      auditAspectDatablocks(['lights:Key', 'lights:Fill'], parseScopes('aspect:lights')).violations,
    ).toEqual([])
    expect(
      auditAspectDatablocks(
        ['materials:M_Glass', 'materials:M_Metal'],
        parseScopes('aspect:materials'),
      ).violations,
    ).toEqual([])
    expect(
      auditAspectDatablocks(['scene.unit_settings'], parseScopes('aspect:scene_settings'))
        .violations,
    ).toEqual([])
  })

  it('names the exact out-of-scope datablock paths', () => {
    const audit = auditAspectDatablocks(
      ['lights:Key', 'materials:M_Metal', 'scene.render'],
      parseScopes('aspect:lights'),
    )
    expect(audit.violations).toEqual([
      { path: 'materials:M_Metal', kind: 'materials' },
      { path: 'scene.render', kind: 'scene.render' },
    ])
    expect(audit.declared).toEqual(['lights'])
    expect(audit.coveredKinds).toEqual(['lights'])
  })

  it('unions several declared aspects and dedupes the report', () => {
    const audit = auditAspectDatablocks(
      ['lights:Key', 'materials:M_A', 'materials:M_A', 'cameras:Cam'],
      parseScopes('aspect:lights, aspect:materials'),
    )
    expect(audit.violations).toEqual([{ path: 'cameras:Cam', kind: 'cameras' }])
    expect(audit.declared).toEqual(['lights', 'materials'])
    expect(audit.coveredKinds.sort()).toEqual(['lights', 'materials'])
  })

  it('treats unknown aspect values as no coverage (never as permission)', () => {
    const audit = auditAspectDatablocks(['lights:Key'], [{ kind: 'aspect', value: 'light' }])
    expect(audit.declared).toEqual([])
    expect(audit.violations).toEqual([])
    const withKnown = auditAspectDatablocks(
      ['lights:Key'],
      [
        { kind: 'aspect', value: 'light' },
        { kind: 'aspect', value: 'lights' },
      ],
    )
    expect(withKnown.declared).toEqual(['lights'])
    expect(withKnown.violations).toEqual([])
  })
})
