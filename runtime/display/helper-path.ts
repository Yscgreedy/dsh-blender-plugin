// Locate the bundled Windows hidden-desktop helper.
//
// Resolution order is explicit: an environment override for development, the
// staged vendor directory that release packaging ships, then the local build
// output under tools/. A missing override never falls back silently: it is the
// answer, so a developer who mistypes the path sees a config failure instead of
// a different build being used.
import fs from 'node:fs'
import path from 'node:path'
import { PKG_ROOT } from '../config.js'

export const HELPER_EXE = 'dsh-blender-hidden-desktop.exe'

export interface HelperResolution {
  path: string | null
  source: string
  checked: string[]
  detail: string
}

export interface HelperResolveOptions {
  env?: NodeJS.ProcessEnv
  pkgRoot?: string
  /**
   * 配置文件键 `hiddenDesktopHelper`（runtime/config.ts 的 CFG.hiddenDesktopHelper）。
   * env 的 DSH_HIDDEN_DESKTOP_HELPER 仍是更高优先级的排错入口：它只该在换机器排障时临时用，
   * 常规部署把它写进配置文件，免得只能靠启动环境（.env 会让宿主启动期抛错）。
   */
  configPath?: string | null
}

export function isHelperFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch (e) {
    return false
  }
}

export function resolveHiddenDesktopHelper(options: HelperResolveOptions = {}): HelperResolution {
  const env = options.env || process.env
  const root = options.pkgRoot || PKG_ROOT
  const checked: string[] = []
  const envOverride = String(env.DSH_HIDDEN_DESKTOP_HELPER || '').trim()
  const fileOverride = String(options.configPath || '').trim()
  const override = envOverride || fileOverride
  if (override) {
    const source = envOverride ? 'env:DSH_HIDDEN_DESKTOP_HELPER' : 'file:hiddenDesktopHelper'
    checked.push(source + '=' + override)
    if (isHelperFile(override)) {
      return { path: override, source, checked, detail: override + ' (' + source + ')' }
    }
    return {
      path: null,
      source,
      checked,
      detail: source + ' points to a missing file: ' + override,
    }
  }
  const candidates = [
    {
      file: path.join(root, 'vendor', 'win-hidden-desktop', HELPER_EXE),
      source: 'vendor/win-hidden-desktop',
    },
    {
      file: path.join(root, 'tools', 'win-hidden-desktop', 'out', HELPER_EXE),
      source: 'tools/win-hidden-desktop/out',
    },
  ]
  for (const candidate of candidates) {
    checked.push(candidate.file)
    if (isHelperFile(candidate.file)) {
      return {
        path: candidate.file,
        source: candidate.source,
        checked,
        detail: candidate.file + ' (' + candidate.source + ')',
      }
    }
  }
  return {
    path: null,
    source: 'none',
    checked,
    detail: 'hidden-desktop helper not found (checked ' + checked.join(', ') + ')',
  }
}
