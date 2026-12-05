import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import { decideHumanEvent } from '../../../runtime/core/sessions/human-edits.js'

const caller = { hostId: 'h', dshSessionId: 's', agentId: 'main', role: 'main' as const }

function attached() {
  const registry = new SessionRegistry(() => [{ instanceId: 'inst-1', ready: true }])
  const result = registry.attach(caller)
  if (!result.ok) throw new Error('attach failed')
  return registry
}

describe('#56 datablock & deletion human-edit tracking', () => {
  it('accepts material, node_tree, world and object deletion records', () => {
    expect(decideHumanEvent('material', { kind: 'material', name: 'Mat_A' })).toMatchObject({
      bucket: 'edit',
    })
    expect(
      decideHumanEvent('node_tree', {
        kind: 'node_tree',
        name: 'Shader Nodetree',
        tree_type: 'ShaderNodeTree',
      }),
    ).toMatchObject({ bucket: 'edit' })
    expect(decideHumanEvent('world', { kind: 'world', name: 'World' })).toMatchObject({
      bucket: 'edit',
    })
  })

  it('blocks matching aspect/exclusive writes on material, node_tree and world edits', () => {
    const registry = attached()
    const recorded = registry.applyHumanEdits('inst-1', [
      { kind: 'material', name: 'Mat_A', revision: 1 },
      { kind: 'node_tree', name: 'Comp', revision: 2, tree_type: 'CompositorNodeTree' },
      { kind: 'world', name: 'World', revision: 3 },
      { kind: 'object', name: 'OldCube', revision: 4, deleted: true, collections: ['COL_A'] },
    ])
    expect(recorded).toBe(4)

    expect(registry.authorizeWrite(caller, undefined, 'aspect:materials').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'aspect:compositor').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'aspect:world').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'aspect:lights').ok).toBe(true)
    expect(registry.authorizeWrite(caller, undefined, 'collection:COL_A').ok).toBe(false)
    expect(registry.authorizeWrite(caller, undefined, 'exclusive').ok).toBe(false)

    const view = registry.list()[0] as { humanModified: Record<string, unknown> }
    expect(view.humanModified.materials).toEqual([{ name: 'Mat_A', revision: 1 }])
    expect(view.humanModified.node_trees).toEqual([{ name: 'Comp', revision: 2 }])
    expect(view.humanModified.worlds).toEqual([{ name: 'World', revision: 3 }])
    expect(view.humanModified.objects).toEqual([{ name: 'OldCube', revision: 4, deleted: true }])
  })
})
