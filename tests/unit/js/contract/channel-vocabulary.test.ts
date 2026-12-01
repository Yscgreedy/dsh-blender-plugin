import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { pkgPath } from '../../../helpers/pkg'

// 渲染通道词表单源门（render channel vocabulary）。
//
// 唯一来源：runtime/py/render/channels_impl/channels.json
//   · runtime/execution/render-channels.ts —— 直接读这个文件（命令尾段与三态回执）
//   · runtime/py/render/channels_impl/metrics.py —— 直接读同目录的同一份文件（numpy 指标侧）
//   · src/tools/run/execute.ts —— 宿主层不能 import runtime 源码，保留一份模型面允许列表；
//     它必须与 JSON 完全一致（这里是宿主侧唯一的 parity 断言）。
//
// 消费方再写字面量就会被这里拒掉：以前三份 CHANNEL_NAMES 靠逐字对拍，现在只允许一份。

const CANONICAL = 'runtime/py/render/channels_impl/channels.json'
const HOST_ALLOWLIST = 'src/tools/run/execute.ts'
const CONSUMERS = [
  'runtime/execution/render-channels.ts',
  'runtime/py/render/channels_impl/metrics.py',
]

/** 单/双引号都收（TS 用单引号，Python 用双引号）。 */
const QUOTED = /'([^'\n]+)'|"([^"\n]+)"/g

function read(relative: string): string {
  return fs.readFileSync(pkgPath(relative), 'utf8')
}

function duplicateFree(names: string[]): string[] {
  return names.filter((name, index) => names.indexOf(name) !== index)
}

describe('render channel vocabulary (single source)', () => {
  it('canonical JSON is a non-empty, duplicate-free string array', () => {
    const parsed: unknown = JSON.parse(read(CANONICAL))
    expect(Array.isArray(parsed)).toBe(true)
    const names = parsed as string[]
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) expect(typeof name).toBe('string')
    expect(duplicateFree(names)).toEqual([])
    expect(names).toContain('render')
  })

  it('host allowlist stays byte-for-byte equal to the canonical list', () => {
    const canonical = JSON.parse(read(CANONICAL)) as string[]
    const host = read(HOST_ALLOWLIST)
    const match = host.match(/export const CHANNEL_NAMES\s*=\s*\[([\s\S]*?)\]/)
    expect(match, HOST_ALLOWLIST + ': 找不到 CHANNEL_NAMES 允许列表').not.toBe(null)
    const names: string[] = []
    for (const item of (match as RegExpMatchArray)[1].matchAll(QUOTED)) {
      const name = item[1] ?? item[2] ?? ''
      if (name) names.push(name)
    }
    expect(names, '宿主允许列表与 channels.json 漂移').toEqual(canonical)
  })

  it('runtime and python consumers read the canonical file instead of copying literals', () => {
    for (const file of CONSUMERS) {
      const text = read(file)
      expect(text, file + ' 没有引用 channels.json').toContain('channels.json')
      expect(
        /CHANNEL_NAMES\s*=\s*\[([\s\S]*?)\]/.test(text) ||
          /CHANNEL_NAMES\s*=\s*\(([\s\S]*?)\)/.test(text),
        file + ' 仍然手写字面量 CHANNEL_NAMES（应读 channels.json）',
      ).toBe(false)
    }
  })
})
