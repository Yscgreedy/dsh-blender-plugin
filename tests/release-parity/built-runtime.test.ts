import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import * as sourceEngine from '../../runtime/engine.js'
import { CONTRACT_ROUTES } from '../../runtime/http/routes/index.js'
import facadeRegistry from '../../config/facades.json'
import capabilityLock from '../fixtures/capability.lock.json'
import pkg from '../../package.json'
import { observe } from './observe.js'

it('matches the real emitted runtime to source and the checked-in release contracts', () => {
  // The plain Node child cannot resolve a missing JS artifact back to a TS source.
  // This lane has no global setup: nothing here rebuilds before observing the disk.
  const child = fileURLToPath(new URL('./observe.ts', import.meta.url))
  const built = JSON.parse(
    execFileSync(process.execPath, [child], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }),
  ) as ReturnType<typeof observe>
  const source = JSON.parse(JSON.stringify(observe(sourceEngine, CONTRACT_ROUTES))) as ReturnType<
    typeof observe
  >
  for (const key of Object.keys(source) as Array<keyof typeof source>)
    expect(built[key], key).toEqual(source[key])
  expect(built.exports).toEqual(
    facadeRegistry.facades['runtime/engine.ts'].exports.map(({ name }) => name).sort(),
  )
  expect(built.version).toBe(pkg.version)
  expect([...built.tools].sort()).toEqual(capabilityLock.tools)
  expect(built.opNames).toHaveLength(capabilityLock.ops_count)
  expect(
    built.families
      .map(({ f, ops }) => ({ f, ops: ops.length }))
      .sort((a, b) => a.f.localeCompare(b.f)),
  ).toEqual(capabilityLock.families)
})
