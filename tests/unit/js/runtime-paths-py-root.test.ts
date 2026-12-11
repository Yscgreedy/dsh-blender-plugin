import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import * as builtPaths from '../../../lib/runtime/paths.js'

describe('runtime paths PY_ROOT wiring', () => {
  it('embeds PY_ROOT (not lib/runtime HERE) as K.runtime_dir in compiled PATH_HELPERS', () => {
    expect(fs.existsSync(path.join(builtPaths.PY_ROOT, 'py', 'core', 'raycast_batch.py'))).toBe(
      true,
    )
    expect(builtPaths.PATH_HELPERS).toContain(
      'K.runtime_dir = ' + JSON.stringify(builtPaths.PY_ROOT),
    )
  })
})
