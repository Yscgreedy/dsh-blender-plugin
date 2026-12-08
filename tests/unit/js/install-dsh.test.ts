import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterAll, describe, expect, it } from 'vitest'
import { pkgPath } from '../../helpers/pkg'

import * as installer from '../../../scripts/install-dsh.mjs'

const tmpDirs: string[] = []
function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

describe('install-dsh helpers', () => {
  it('parses link / file / version dependencies', () => {
    expect(
      installer.parseDependency({ dependencies: { 'dsh-blender-plugin': 'link:D:/w/x' } }),
    ).toMatchObject({
      kind: 'link',
      target: 'D:/w/x',
    })
    expect(
      installer.parseDependency({ dependencies: { 'dsh-blender-plugin': 'file:C:/pkgs/x' } }),
    ).toMatchObject({
      kind: 'file',
      target: 'C:/pkgs/x',
    })
    expect(
      installer.parseDependency({ dependencies: { 'dsh-blender-plugin': '3.3.0' } }),
    ).toMatchObject({
      kind: 'version',
      target: null,
    })
    expect(installer.parseDependency({ dependencies: {} })).toBe(null)
  })

  it('plans copy/remove from content hashes and never touches runtime/ext', () => {
    const previous = {
      'lib/a.js': 'h1',
      'lib/old.js': 'h2',
      'docs/old.md': 'h3',
      'runtime/ext/venv/x.txt': 'h4',
      '__pycache__/a.pyc': 'h5',
    }
    const next = { 'lib/a.js': 'h1', 'lib/b.js': 'h6' }
    const plan = installer.mergePlan(previous, next)
    expect(plan.copy).toEqual(['lib/b.js'])
    expect(plan.remove).toEqual(['docs/old.md', 'lib/old.js'])
    expect(plan.keptProtected).toEqual(['__pycache__/a.pyc', 'runtime/ext/venv/x.txt'])
    expect(installer.isProtected('runtime/ext/venv/Scripts/python.exe')).toBe(true)
    expect(installer.isProtected('lib/index.js')).toBe(false)
  })

  it('resolves a profile from DSH_HOME/profiles and rejects non-profiles', () => {
    const home = tmpDir('dsh-home-')
    const profile = path.join(home, 'profiles', 'desktop')
    fs.mkdirSync(profile, { recursive: true })
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'plugins: []\n', 'utf8')
    fs.mkdirSync(path.join(home, 'profiles', 'empty'), { recursive: true })
    expect(
      installer.resolveProfileDir({ env: { DSH_HOME: home, DSH_PROFILE: 'desktop' }, home }),
    ).toBe(profile)
    expect(installer.resolveProfileDir({ env: { DSH_HOME: home }, home })).toBe(profile)
    expect(installer.looksLikeProfile(path.join(home, 'profiles', 'empty'))).toBe(false)
  })

  it('resolves --profile acp by profile name under DSH_HOME/profiles as well as by path', () => {
    const home = tmpDir('dsh-home-named-')
    const profiles = path.join(home, 'profiles')
    for (const name of ['acp', 'headless', 'dsh-tui']) {
      const dir = path.join(profiles, name)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), 'plugins: []\n', 'utf8')
    }
    const env = { DSH_HOME: home }
    // 名字（新行为）：--profile acp 不再只认目录路径
    expect(installer.resolveProfileDir({ profile: 'acp', env, home })).toBe(
      path.join(profiles, 'acp'),
    )
    expect(installer.resolveProfileDir({ profile: 'headless', env, home })).toBe(
      path.join(profiles, 'headless'),
    )
    // 显式目录路径（旧行为）保持不变
    expect(
      installer.resolveProfileDir({ profile: path.join(profiles, 'dsh-tui'), env, home }),
    ).toBe(path.join(profiles, 'dsh-tui'))
    // 明确点名但不存在：不再静默落回「最新 profile」
    expect(installer.resolveProfileDir({ profile: 'nope', env, home })).toBe(null)
  })

  it('annotates where the profile came from', () => {
    const home = tmpDir('dsh-home-source-')
    const profiles = path.join(home, 'profiles')
    const desktop = path.join(profiles, 'desktop')
    const acp = path.join(profiles, 'acp')
    for (const dir of [desktop, acp]) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), 'plugins: []\n', 'utf8')
    }
    expect(
      installer.resolveProfileInfo({ profile: 'acp', env: { DSH_HOME: home }, home }),
    ).toMatchObject({ dir: acp, source: 'flag' })
    expect(
      installer.resolveProfileInfo({ env: { DSH_HOME: home, DSH_PROFILE_DIR: desktop }, home }),
    ).toMatchObject({ dir: desktop, source: 'DSH_PROFILE_DIR' })
    expect(
      installer.resolveProfileInfo({ env: { DSH_HOME: home, DSH_PROFILE: 'acp' }, home }),
    ).toMatchObject({ dir: acp, source: 'DSH_PROFILE' })
    expect(installer.resolveProfileInfo({ env: { DSH_HOME: home }, home }).source).toMatch(
      /^(latest|DSH_PROFILE_DIR|DSH_PROFILE|flag)$/,
    )
  })

  it('ensureProfileBundle appends the plugin without dropping existing bundles', () => {
    const empty: any = { name: 'profile' }
    expect(installer.ensureProfileBundle(empty)).toEqual({
      changed: true,
      bundles: ['dsh-blender-plugin'],
    })
    expect(empty.dsh.profile.bundles).toEqual(['dsh-blender-plugin'])
    // 幂等：已经在里面就不改，也不重复追加
    expect(installer.ensureProfileBundle(empty)).toEqual({
      changed: false,
      bundles: ['dsh-blender-plugin'],
    })

    const existing = { dsh: { profile: { bundles: ['other-plugin', 'dsh-blender-plugin'] } } }
    expect(installer.ensureProfileBundle(existing)).toEqual({
      changed: false,
      bundles: ['other-plugin', 'dsh-blender-plugin'],
    })

    const partial = { dsh: { profile: { bundles: ['other-plugin'] } } }
    expect(installer.ensureProfileBundle(partial)).toEqual({
      changed: true,
      bundles: ['other-plugin', 'dsh-blender-plugin'],
    })

    // bundles 不是数组（坏配置）也当成空数组处理，不吞掉 dsh 其它键
    const broken = { dsh: { client: { platform: 'web' }, profile: { bundles: 'nope' } } }
    expect(installer.ensureProfileBundle(broken).bundles).toEqual(['dsh-blender-plugin'])
    expect(broken.dsh.client).toEqual({ platform: 'web' })
    // 自定义名字
    expect(installer.ensureProfileBundle({}, 'other').bundles).toEqual(['other'])
  })

  it('link dry-run reports whether the bundle entry is missing', () => {
    const home = tmpDir('dsh-home-link-')
    const withBundle = path.join(home, 'profiles', 'acp')
    const withoutBundle = path.join(home, 'profiles', 'headless')
    for (const [dir, bundles] of [
      [withBundle, ['dsh-blender-plugin']],
      [withoutBundle, ['something-else']],
    ] as Array<[string, string[]]>) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), 'plugins: []\n', 'utf8')
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify(
          {
            name: 'profile',
            dependencies: { 'dsh-blender-plugin': 'link:D:/somewhere' },
            dsh: { profile: { bundles } },
          },
          null,
          2,
        ),
        'utf8',
      )
    }
    const run = (name: string) => {
      const result = spawnSync(
        process.execPath,
        [
          pkgPath('scripts/install-dsh.mjs'),
          '--mode',
          'link',
          '--profile',
          name,
          '--dry-run',
          '--json',
        ],
        {
          cwd: pkgPath(),
          encoding: 'utf8',
          timeout: 120_000,
          env: { ...process.env, DSH_HOME: home },
        },
      )
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(String(result.stdout).trim())
    }
    const missing = run('headless')
    expect(missing.mode).toBe('link')
    expect(missing.profile).toBe(withoutBundle)
    expect(missing.profileSource).toBe('flag')
    expect(missing.link.bundleMissing).toBe(true)
    expect(missing.link.write).toBe(true)
    const present = run('acp')
    expect(present.link.bundleMissing).toBe(false)
    // dry-run 不落盘
    expect(
      JSON.parse(fs.readFileSync(path.join(withBundle, 'package.json'), 'utf8')).dsh.profile
        .bundles,
    ).toEqual(['dsh-blender-plugin'])
  })

  it('picks the newest Blender version dir that actually has extensions/', () => {
    const root = tmpDir('blender-root-')
    for (const version of ['5.2', '5.3']) {
      fs.mkdirSync(path.join(root, version, 'extensions', 'user_default'), { recursive: true })
    }
    fs.mkdirSync(path.join(root, 'config'), { recursive: true })
    const roots = [root]
    expect(installer.pickBlenderVersionDir(roots)?.name).toBe('5.3')
    expect(installer.pickBlenderVersionDir(roots, '5.2')?.name).toBe('5.2')
    expect(installer.pickBlenderVersionDir([tmpDir('empty-blender-')])).toBe(null)
  })

  it('dry-run CLI reports the plan for a fixture profile without touching it', () => {
    const profile = tmpDir('dsh-profile-')
    const pkgDir = tmpDir('dsh-pkg-')
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'plugins: []\n', 'utf8')
    fs.writeFileSync(
      path.join(profile, 'package.json'),
      JSON.stringify(
        {
          name: 'profile',
          dependencies: { 'dsh-blender-plugin': 'file:' + pkgDir.replace(/\\/g, '/') },
        },
        null,
        2,
      ),
      'utf8',
    )
    const run = spawnSync(
      process.execPath,
      [pkgPath('scripts/install-dsh.mjs'), '--profile', profile, '--dry-run', '--json'],
      { cwd: pkgPath(), encoding: 'utf8', timeout: 120_000 },
    )
    expect(run.status, run.stderr).toBe(0)
    const report = JSON.parse(String(run.stdout).trim())
    expect(report.profile).toBe(profile)
    expect(report.target).toBe(pkgDir)
    expect(report.files).toBeGreaterThan(500)
    expect(report.copy).toBeGreaterThan(0)
    expect(report.dryRun).toBe(true)
    // dry-run 不落盘：fixture 里没有 manifest / lib
    expect(fs.existsSync(path.join(pkgDir, '.dsh-install-manifest.json'))).toBe(false)
  })
})
