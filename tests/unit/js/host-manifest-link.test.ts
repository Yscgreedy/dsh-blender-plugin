import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { hostLayerRoot } from '../../../src/host/backend/host-manifest.js'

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
