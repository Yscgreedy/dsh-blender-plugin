import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { newestSource } from '../../../scripts/ensure-build.mjs'
import { hostLayerRoot } from '../../../src/host/backend/host-manifest.js'
import { findExtDir, findPackageRoot } from '../../../runtime/ext/ext-dir.js'
import { PKG_ROOT } from '../../helpers/pkg'
import * as builtPaths from '../../../lib/runtime/paths.js'

/**
 * “包/运行时到底在哪”四件套合并（一个文件装载，用例名与断言逐条保留）：
 *   · host-manifest-link.test.ts   → describe('hostLayerRoot 归一化到真实路径')
 *   · ext-dir.test.ts              → describe('ext install directory resolution')
 *   · ensure-build-fresh.test.ts   → describe('ensure-build freshness')
 *   · runtime-paths-py-root.test.ts→ describe('runtime paths PY_ROOT wiring')
 */

/**
 * link/junction 安装（profile/node_modules/dsh-blender-plugin → 仓库）时，
 * 宿主层根必须按**真实路径**算：否则宿主 fiber 按链接路径写清单（C:\...\node_modules\...），
 * Gateway 按真实路径（D:\...）查表 → 永远查到别人的清单，宿主角逐降级成 unknown。
 */
describe('hostLayerRoot 归一化到真实路径', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-host-root-'))
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('链接进来的 <link>/lib 解析成目标仓库的 lib', () => {
    const repo = path.join(tmp, 'repo')
    const lib = path.join(repo, 'lib')
    fs.mkdirSync(lib, { recursive: true })
    const link = path.join(tmp, 'profile', 'node_modules', 'dsh-blender-plugin')
    fs.mkdirSync(path.dirname(link), { recursive: true })
    fs.symlinkSync(repo, link, 'junction')

    expect(hostLayerRoot(path.join(link, 'lib'))).toBe(fs.realpathSync(lib))
  })

  it('普通目录保持原样（不改行为）', () => {
    const lib = path.join(tmp, 'plain', 'lib')
    fs.mkdirSync(lib, { recursive: true })
    expect(hostLayerRoot(lib)).toBe(fs.realpathSync(lib))
  })
})

describe('ext install directory resolution', () => {
  const dirs: string[] = []

  function tempPkg(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ext-dir-'))
    dirs.push(dir)
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"dsh-blender-plugin"}')
    return dir
  }

  afterEach(() => {
    while (dirs.length) {
      const dir = dirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('finds the package root and runtime/ext from the built lib/runtime/ext layout', () => {
    const pkg = tempPkg()
    const runner = path.join(pkg, 'lib', 'runtime', 'ext', 'gltf_validate_runner.js')
    fs.mkdirSync(path.dirname(runner), { recursive: true })
    fs.writeFileSync(runner, '')
    expect(findPackageRoot(pathToFileURL(runner))).toBe(pkg)
    expect(findExtDir(pathToFileURL(runner))).toBe(path.join(pkg, 'runtime', 'ext'))
  })

  it('finds runtime/ext from the source runtime/ext layout', () => {
    const pkg = tempPkg()
    const runner = path.join(pkg, 'runtime', 'ext', 'gltf_validate_runner.ts')
    fs.mkdirSync(path.dirname(runner), { recursive: true })
    fs.writeFileSync(runner, '')
    expect(findPackageRoot(pathToFileURL(runner))).toBe(pkg)
    expect(findExtDir(pathToFileURL(runner))).toBe(path.join(pkg, 'runtime', 'ext'))
  })
})

/**
 * `src/client/index.js` 是浏览器 bundle 的**源**（build-client 原样拷成 `lib/client.js`）。
 * 新鲜度检查原先只盯 .ts / .mjs / .json：只改客户端时 lib/ 被当成「还新」，面板测试就会跑在
 * 旧产物上 —— 2026-12-05 改面板时撞上了（新测试一直报旧行为，像是没生效）。
 */
describe('ensure-build freshness', () => {
  it('counts a .js source under the watched dirs as a build input', () => {
    const probe = path.join(
      PKG_ROOT,
      'tests',
      'helpers',
      '.freshness-probe-' + String(process.pid) + '.js',
    )
    fs.writeFileSync(probe, '// probe\n')
    try {
      const mtime = fs.statSync(probe).mtimeMs
      expect(newestSource()).toBeGreaterThanOrEqual(mtime)
    } finally {
      fs.rmSync(probe, { force: true })
    }
  })
})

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
