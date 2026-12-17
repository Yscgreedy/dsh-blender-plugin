#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureBuild } from '../../scripts/ensure-build.mjs'

const exe = process.env.DSH_BLENDER_EXE
assert.ok(exe && existsSync(exe), 'Set DSH_BLENDER_EXE to a supported Blender executable.')
const version = execFileSync(exe, ['--version'], { encoding: 'utf8' }).split('\n')[0]
const workDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-headless-exit-'))
process.env.DSH_BLENDER_WORKDIR = workDir

try {
  ensureBuild()
  const { JobQueue } = await import('../../lib/runtime/core/queue/manager.js')
  const { SpawnJobExecutor } = await import('../../lib/runtime/core/queue/spawn-executor.js')
  const { MemoryJobStore } = await import('../../lib/runtime/core/queue/store.js')
  const caller = { hostId: 'e2e', dshSessionId: 'e2e', agentId: 'e2e-main', role: 'main' }
  const queue = new JobQueue({
    executor: new SpawnJobExecutor({ blenderExe: exe, tempRoot: workDir }),
    store: new MemoryJobStore(),
  })

  async function headless(params, expectedState, exitCode, marker) {
    const job = queue.submit(caller, {
      kind: 'headless',
      device: 'cpu',
      timeout_ms: 30000,
      ...params,
    })
    const waited = await queue.wait(caller, job.id, 45000)
    const collected = queue.collect(caller, job.id, 4000)
    assert.equal(waited.job?.state, expectedState, marker ?? 'catalog audit')
    assert.equal(collected.job?.state, expectedState)
    assert.equal(collected.job.result.exitCode, exitCode)
    if (marker) assert.ok(collected.job.logs.stderr.includes(marker), collected.job.logs.stderr)
    return collected.job
  }

  const inlineMarker = 'DSH_INLINE_SCRIPT_FAILURE'
  await headless({ script: `raise RuntimeError("${inlineMarker}")` }, 'failed', 1, inlineMarker)
  const fileMarker = 'DSH_SCRIPT_FILE_FAILURE'
  const scriptFile = path.join(workDir, 'script with spaces.py')
  writeFileSync(scriptFile, `raise ValueError("${fileMarker}")\n`)
  await headless({ script_file: scriptFile }, 'failed', 1, fileMarker)
  console.log('PASS inline and script_file failures are nonzero and retain stderr')

  const blend = path.join(workDir, 'scene.blend')
  const diagnostic = 'Traceback (most recent call last): informational text'
  await headless(
    {
      script: [
        'import bpy, sys',
        `print(${JSON.stringify(diagnostic)}, file=sys.stderr)`,
        `bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(blend)})`,
      ].join('\n'),
    },
    'completed',
    0,
    diagnostic,
  )
  assert.ok(readFileSync(blend).length > 0)
  const audited = await headless({ file: blend, catalog_op: 'audit_mesh' }, 'completed', 0)
  assert.ok(audited.result.parsed && typeof audited.result.parsed === 'object')
  console.log('PASS success keeps the .blend despite stderr; local catalog audit completes')
  console.log('PASS queue headless Python exit · ' + version)
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
