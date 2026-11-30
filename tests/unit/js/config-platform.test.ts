import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import * as config from '../../../runtime/config.js'
import * as platform from '../../../runtime/config/platform.js'
import { pkgPath } from '../../helpers/pkg'

// config 拆分（docs/待办收益审计-2026-11-30.md）：平台判据从 runtime/config.ts 搬到
// runtime/config/platform.ts。这一层 own 「宿主是 Windows / macOS / WSL / 原生 Linux、
// 发行版叫什么、%LOCALAPPDATA% 在哪、Blender 要不要 Windows 路径」。
//
// 本文件锁两件事：
//   ① 只有一份实现 —— runtime/config.ts 是转出而不是复制（同一个函数引用）；
//   ② 判据在四种平台上仍然可对拍（跨 OS 路径改写的完整行为表在 platform-paths.test.ts）。

describe('platform facts are re-exported, not copied', () => {
  it('keeps one implementation behind runtime/config.ts', () => {
    expect(config.IS_WIN).toBe(platform.IS_WIN)
    expect(config.IS_MAC).toBe(platform.IS_MAC)
    expect(config.DISTRO).toBe(platform.DISTRO)
    expect(config.blenderUsesWindowsPaths).toBe(platform.blenderUsesWindowsPaths)
    expect(config.linuxDistroName).toBe(platform.linuxDistroName)
  })

  it('does not import runtime/config.ts back (no module cycle)', () => {
    const source = fs.readFileSync(pkgPath('runtime/config/platform.ts'), 'utf8')
    expect(source).not.toMatch(/from\s+['"][^'"]*\bconfig\.js['"]/)
    expect(source).not.toContain('CFG')
  })

  it('exports exactly the platform surface (a new export is a reviewed decision)', () => {
    expect(Object.keys(platform).sort()).toEqual([
      'DISTRO',
      'IS_MAC',
      'IS_WIN',
      'blenderUsesWindowsPaths',
      'linuxDistroName',
      'winLocalAppData',
    ])
  })
})

describe('host flags', () => {
  it('derives both flags from process.platform and never overlaps', () => {
    expect(platform.IS_WIN).toBe(process.platform === 'win32')
    expect(platform.IS_MAC).toBe(process.platform === 'darwin')
    expect(platform.IS_WIN && platform.IS_MAC).toBe(false)
  })

  it('uses WSL_DISTRO_NAME when present, Ubuntu otherwise', () => {
    expect(platform.DISTRO).toBe(process.env.WSL_DISTRO_NAME || 'Ubuntu')
  })
})

describe('linuxDistroName', () => {
  it('reports a non-empty name on every platform', () => {
    const name = platform.linuxDistroName()
    expect(typeof name).toBe('string')
    expect(name.trim().length).toBeGreaterThan(0)
  })

  it('takes the name from /etc/os-release when that file is readable', () => {
    let osRelease = ''
    try {
      osRelease = fs.readFileSync('/etc/os-release', 'utf8')
    } catch (e) {
      /* Windows / macOS: falls back to the platform label */
    }
    if (/^(?:PRETTY_)?NAME=/m.test(osRelease)) {
      expect(osRelease).toContain(platform.linuxDistroName())
    } else {
      expect(platform.linuxDistroName()).toBe('linux')
    }
  })
})

describe('winLocalAppData', () => {
  it('answers from the host environment and caches the probe', () => {
    const first = platform.winLocalAppData()
    if (process.platform === 'win32') {
      expect(first).toBe(process.env.LOCALAPPDATA || null)
    } else if (process.platform === 'darwin') {
      expect(first).toBeNull()
    } else if (first !== null) {
      // WSL interop: only a Windows drive path is accepted, never a POSIX path
      expect(first).toMatch(/^[A-Za-z]:\\/)
    }
    expect(platform.winLocalAppData()).toBe(first)
  })
})

describe('blenderUsesWindowsPaths', () => {
  it('keeps the four-platform decision table after the move', () => {
    const cases: Array<[string, string, boolean, unknown, boolean]> = [
      ['win32 always uses Windows paths', 'win32', false, null, true],
      ['darwin is always POSIX', 'darwin', true, 'C:\\Blender\\blender.exe', false],
      [
        'native linux is POSIX even for a .exe path',
        'linux',
        false,
        'C:\\Blender\\blender.exe',
        false,
      ],
      ['WSL + Linux Blender stays POSIX', 'linux', true, '/opt/blender/blender', false],
      ['WSL + Windows Blender maps paths', 'linux', true, '/mnt/c/Blender/blender.exe', true],
      ['WSL without a configured Blender stays POSIX', 'linux', true, undefined, false],
    ]
    for (const [label, host, isWsl, exe, want] of cases) {
      expect(platform.blenderUsesWindowsPaths(host, isWsl, exe), label).toBe(want)
    }
  })
})
