import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pkgPath } from '../../helpers/pkg'

const builder = 'scripts/build-extension.mjs'
const archive = 'extension/dsh_blender_bridge.zip'
const moduleSource = 'extension/dsh_blender_bridge/command_registry.py'
let fixture: string

function invoke(...args: string[]) {
  return spawnSync(process.execPath, [builder, ...args], { cwd: fixture, encoding: 'utf8' })
}

function readArchive() {
  return fs.readFileSync(path.join(fixture, archive))
}

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-addon-archive-'))
  for (const entry of [builder, 'extension', 'config/gateway.json']) {
    const dest = path.join(fixture, entry)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.cpSync(pkgPath(entry), dest, {
      recursive: true,
      filter: (source) => !source.endsWith('.zip') && !source.includes('__pycache__'),
    })
  }
  const built = invoke()
  expect(built.status, built.stderr).toBe(0)
})

afterEach(() => {
  fs.rmSync(fixture, { recursive: true, force: true })
})

describe('checked-in Blender archive parity', () => {
  it('accepts a canonical archive without rewriting it, even with CRLF sources', () => {
    const source = path.join(fixture, moduleSource)
    const before = readArchive()
    const stamp = fs.statSync(path.join(fixture, archive)).mtimeMs
    fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace(/\r?\n/g, '\r\n'))
    const checked = invoke('--check')
    expect(checked.status, checked.stderr).toBe(0)
    expect(JSON.parse(checked.stdout).check).toBe(true)
    expect(readArchive()).toEqual(before)
    expect(fs.statSync(path.join(fixture, archive)).mtimeMs).toBe(stamp)
    expect(invoke().status).toBe(0)
    expect(readArchive()).toEqual(before)
  })

  it('rejects stale bytes even when the archive member names and versions have not changed', () => {
    const before = readArchive()
    fs.appendFileSync(path.join(fixture, moduleSource), '\n# source-only edit\n')
    const checked = invoke('--check')
    expect(checked.status).toBe(1)
    expect(checked.stderr).toContain('npm run build:extension')
    expect(readArchive()).toEqual(before)
  })

  it('rejects missing and extra members relative to source', () => {
    const before = readArchive()
    const added = path.join(fixture, 'extension/dsh_blender_bridge/parity_fixture.py')
    fs.writeFileSync(added, '# must be archived\n')
    expect(invoke('--check').status).toBe(1)
    expect(readArchive()).toEqual(before)
    expect(invoke().status).toBe(0)
    fs.unlinkSync(added)
    const extra = readArchive()
    expect(invoke('--check').status).toBe(1)
    expect(readArchive()).toEqual(extra)
  })

  it('fails without creating a missing archive', () => {
    fs.unlinkSync(path.join(fixture, archive))
    const checked = invoke('--check')
    expect(checked.status).toBe(1)
    expect(checked.stderr).toContain('npm run build:extension')
    expect(fs.existsSync(path.join(fixture, archive))).toBe(false)
  })
})
