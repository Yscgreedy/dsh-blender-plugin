import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ASPECTS, UNOWNED_DATABLOCKS } from '../../../runtime/core/sessions/scopes.js'

/**
 * The aspect contract fixture is the data bridge between the TypeScript table and
 * the Python probe:
 *
 * - this test proves the committed JSON is exactly the live ASPECTS projection;
 * - tests/unit/python/test_aspect_probe.py proves kit.aspect_probe() emits exactly
 *   the same datablock ids under a fake bpy.
 *
 * Neither side asserts on source strings; both execute their real code.
 */
const FIXTURE = new URL('../../fixtures/aspect-contract.json', import.meta.url)

function projection(): Record<string, unknown> {
  const aspects: Record<string, { datablocks: string[]; objects: string[] }> = {}
  for (const spec of [...ASPECTS].sort((a, b) => a.name.localeCompare(b.name))) {
    aspects[spec.name] = {
      datablocks: [...spec.datablocks].sort(),
      objects: [...spec.objectTypes].sort(),
    }
  }
  const datablocks = [...new Set(Object.values(aspects).flatMap((a) => a.datablocks))].sort()
  const unowned = [...new Set(UNOWNED_DATABLOCKS)].sort()
  return {
    version: 1,
    aspects,
    datablocks,
    unowned,
    probes: [...new Set([...datablocks, ...unowned])].sort(),
    objects: [...new Set(Object.values(aspects).flatMap((a) => a.objects))].sort(),
  }
}

const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>

describe('aspect contract fixture (TS side)', () => {
  it('is exactly the live ASPECTS + UNOWNED projection', () => {
    expect(fixture).toEqual(projection())
  })

  it('keeps owned and unowned probe ids disjoint and complete', () => {
    const owned = fixture.datablocks as string[]
    const unowned = fixture.unowned as string[]
    expect(new Set(fixture.probes as string[])).toEqual(new Set([...owned, ...unowned]))
    for (const id of unowned) expect(owned).not.toContain(id)
  })

  it('moves the frame window out of scene_settings (frames: owns it)', () => {
    const datablocks = fixture.datablocks as string[]
    const unowned = fixture.unowned as string[]
    expect(datablocks).not.toContain('scene.frame_start')
    expect(unowned).toContain('scene.frame_start')
    // Colour management is a scene setting and must be owned.
    expect(datablocks).toContain('scene.view_settings')
  })
})
