/**
 * 平台事实层 —— 「Node 与 Blender 是不是同一个命名空间」的判据都放这里。
 *
 * 为什么要独立一层（docs/待办收益审计-2026-11-30.md 的「config 拆分」项）：配置
 * 「看着对但不生效」的第二大来源不是解析顺序，而是**平台判据** —— Windows / macOS /
 * WSL / 原生 Linux 四种宿主下，%LOCALAPPDATA%、发行版名、以及「路径要不要跨 OS
 * 改写」的答案完全不同。判据集中到一个不 import runtime/config.ts 的模块里，单测才能
 * 单独对拍（tests/unit/js/config-platform.test.ts）；配置组装与归一化仍留在
 * runtime/config.ts。
 *
 * 本切片边界：detectWsl / winToWsl / wslToWin 仍在 runtime/config.ts ——
 * tests/unit/js/platform-paths.test.ts 的 source guard 直接 grep 那个文件里的分支标记，
 * 搬走它们要同时改 guard（同类拆分的既有做法：blender-detect 拆出去时 guard 改成拼接
 * 两个文件）。这一刀只搬不依赖 WSL 判据的平台事实。
 */
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'

export const IS_WIN = process.platform === 'win32'
/** macOS：宿主与 Blender 同机同 OS，没有 Windows/WSL 的跨 OS 路径问题 */
export const IS_MAC = process.platform === 'darwin'

/** WSL 发行版名（拼 UNC 用）；非 WSL 平台只用于诊断显示，见 linuxDistroName() */
export const DISTRO = process.env.WSL_DISTRO_NAME || 'Ubuntu'

/** 原生 Linux 的发行版名（只喂 /doctor 的显示字段；WSL 用 DISTRO） */
export function linuxDistroName(): string {
  try {
    const t = fs.readFileSync('/etc/os-release', 'utf8')
    const m = t.match(/^PRETTY_NAME="?([^"\n]+)"?/m) || t.match(/^NAME="?([^"\n]+)"?/m)
    if (m) return m[1].trim()
  } catch (e) {
    /* 读不到就退回平台名，不编 */
  }
  return 'linux'
}

/** 在 WSL 里问 Windows 要 %LOCALAPPDATA%（Windows 直接读进程环境；没有互操作时返回 null） */
let _lad: string | null | undefined
export function winLocalAppData(): string | null {
  if (_lad !== undefined) return _lad
  _lad = null
  if (IS_WIN) {
    _lad = process.env.LOCALAPPDATA || null
    return _lad
  }
  if (IS_MAC) return null // macOS 无 %LOCALAPPDATA%；也不需要调 cmd.exe
  try {
    // cwd 要给 Windows 侧目录：在 UNC 路径下 cmd.exe 会警告 "UNC 路径不支持" 并回退到 C:Windows
    const cwd = fs.existsSync('/mnt/c') ? '/mnt/c' : fs.existsSync('/mnt/d') ? '/mnt/d' : undefined
    // windowsHide: WSL 侧 spawn Windows 可执行体（cmd.exe，console-subsystem）时避免新配控制台（issue #43）
    const out = execFileSync('cmd.exe', ['/c', 'echo', '%LOCALAPPDATA%'], {
      encoding: 'utf8',
      timeout: 5000,
      cwd: cwd,
      windowsHide: true,
    }).trim()
    if (/^[A-Za-z]:\\/.test(out)) _lad = out
  } catch (e) {
    /* 无 interop（纯 Linux）→ 走 os.tmpdir() */
  }
  return _lad
}

/**
 * Blender 进程是否使用 Windows 路径（而不是与宿主相同的 POSIX 路径）。
 *
 * 3.0 的规则是「Windows 宿主 / macOS 宿主 / 其余一律当 WSL+Windows Blender」。3.1 起
 * Linux（含 WSL 里的 Linux Blender）也能被 virtual-gui provider 拉起，因此 WSL 不再
 * 自动意味着 Blender 在 Windows 侧：只有配置的 Blender 可执行文件本身是 Windows 程序
 * 时才做 /mnt 与 UNC 映射，否则必须把宿主路径原样交给同机的 Linux Blender。
 *
 * 判据是纯函数，便于在任意平台对拍（tests/unit/js/platform-paths.test.ts /
 * tests/unit/js/config-platform.test.ts）。
 */
export function blenderUsesWindowsPaths(
  platform: string,
  isWsl: boolean,
  blenderExe: unknown,
): boolean {
  if (platform === 'win32') return true
  if (platform === 'darwin') return false
  if (!isWsl) return false
  const exe = String(blenderExe || '')
  return /\.exe$/i.test(exe) || /^[A-Za-z]:[\\/]/.test(exe)
}
