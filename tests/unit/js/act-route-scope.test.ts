/**
 * /act route scope surface (issue #34 owner-path + cross-holder): the owner path must audit its own
 * declaration, and an aspect that claims a LIGHT object must not override another
 * holder's object-name grant.
 */
import { describe, expect, it } from 'vitest'
import { declaredWriteScopes, pyScopeViolations } from '../../../runtime/http/routes/act.js'
import { formatScopeViolation } from '../../../runtime/core/sessions/scope-receipt.js'
import type { ScopeSpec } from '../../../runtime/core/sessions/scopes.js'
import type { SessionRecord } from '../../../runtime/core/sessions/types.js'

function sessionWith(
  grants: Array<{ id: string; agentId: string; scopes: ScopeSpec[] }>,
): SessionRecord {
  const map = new Map(
    grants.map((g) => [
      g.id,
      { id: g.id, holder: { agentId: g.agentId }, scopes: g.scopes } as never,
    ]),
  )
  return { grants: map } as unknown as SessionRecord
}

function deps(session: SessionRecord) {
  return { sessionRegistry: { getSession: () => session } }
}

const LIGHTS: ScopeSpec[] = [{ kind: 'aspect', value: 'lights' }]

describe('declaredWriteScopes: the owner declaration reaches the engine (owner-path)', () => {
  it('reads write_scope / write_scopes / scope and keeps an empty declaration empty', () => {
    expect(declaredWriteScopes({ write_scope: 'aspect:lights' })).toEqual(LIGHTS)
    expect(declaredWriteScopes({ write_scopes: ['aspect:lights', 'prefix:LGT-'] })).toEqual([
      { kind: 'aspect', value: 'lights' },
      { kind: 'prefix', value: 'LGT-' },
    ])
    expect(declaredWriteScopes({ scope: 'aspect:materials' })).toEqual([
      { kind: 'aspect', value: 'materials' },
    ])
    expect(declaredWriteScopes({ code: 'print(1)' })).toEqual([])
  })
})

describe('pyScopeViolations: aspect object types vs real names (cross-holder)', () => {
  it('allows a new LIGHT object the aspect owns', () => {
    const session = sessionWith([{ id: 'g1', agentId: 'lighter', scopes: LIGHTS }])
    const violations = pyScopeViolations(
      deps(session),
      { sessionId: 's', grantId: 'g1' },
      {
        changedObjects: ['LGT-Key'],
        changedObjectTypes: { 'LGT-Key': 'LIGHT' },
        changedObjectCollections: {},
      },
    )
    expect(violations).toEqual([])
  })

  it('refuses a MESH object the aspect does not own, by name', () => {
    const session = sessionWith([{ id: 'g1', agentId: 'lighter', scopes: LIGHTS }])
    const violations = pyScopeViolations(
      deps(session),
      { sessionId: 's', grantId: 'g1' },
      {
        changedObjects: ['Chair'],
        changedObjectTypes: { Chair: 'MESH' },
        changedObjectCollections: {},
      },
    )
    expect(violations).toEqual(['Chair'])
  })

  it('does not let aspect:lights override another holder prefix on the same name', () => {
    const session = sessionWith([
      { id: 'g1', agentId: 'lighter', scopes: LIGHTS },
      { id: 'g2', agentId: 'modeller', scopes: [{ kind: 'prefix', value: 'Lamp' }] },
    ])
    const violations = pyScopeViolations(
      deps(session),
      { sessionId: 's', grantId: 'g1' },
      {
        changedObjects: ['Lamp-Key', 'LGT-Key'],
        changedObjectTypes: { 'Lamp-Key': 'LIGHT', 'LGT-Key': 'LIGHT' },
        changedObjectCollections: {},
      },
    )
    expect(violations).toEqual(['Lamp-Key'])
  })

  it('keeps prefix/collection grants unchanged and skips calls without a grant', () => {
    const session = sessionWith([
      { id: 'g1', agentId: 'modeller', scopes: [{ kind: 'prefix', value: 'CHAIR_' }] },
    ])
    expect(
      pyScopeViolations(
        deps(session),
        { sessionId: 's', grantId: 'g1' },
        {
          changedObjects: ['CHAIR_A', 'Other'],
          changedObjectTypes: { CHAIR_A: 'MESH', Other: 'MESH' },
          changedObjectCollections: {},
        },
      ),
    ).toEqual(['Other'])
    expect(
      pyScopeViolations(deps(session), null, {
        changedObjects: ['Anything'],
        changedObjectTypes: { Anything: 'MESH' },
        changedObjectCollections: {},
      }),
    ).toEqual([])
  })
})

describe('formatScopeViolation: one sentence for engine and route (receipt)', () => {
  it('is null when nothing is out of scope', () => {
    expect(formatScopeViolation({ objects: [], datablocks: [] })).toBeNull()
    expect(formatScopeViolation({})).toBeNull()
  })

  it('names the object count and the exact datablock paths', () => {
    const text = formatScopeViolation({
      objects: ['Chair'],
      datablocks: ['materials:M_A', 'scene.render'],
      rolledBack: ['_new'],
      purgedMeshes: ['_new_mesh'],
      unrolled: ['Chair'],
    })
    expect(String(text)).toContain('1 个改动对象不在本次 grant 声明的写作用域内：Chair')
    expect(String(text)).toContain('datablock 越界: materials:M_A, scene.render')
    expect(String(text)).toContain('已回滚新建对象: _new')
    expect(String(text)).toContain('未回滚（已存在对象被改）: Chair')
  })

  it('supports a datablock-only violation (no objects)', () => {
    const text = String(formatScopeViolation({ datablocks: ['scene.unit_settings'] }))
    expect(text.startsWith('scope_violation: datablock 越界: ')).toBe(true)
    expect(text).not.toContain('个改动对象')
  })
})
