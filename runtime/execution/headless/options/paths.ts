// headless 选项：路径/脚本/输入文件解析
import fs from 'node:fs'
import { winToWsl, wslToWin } from '../../../config.js'
import { WIN_TMP } from '../../../paths.js'
import { describeMissingInput, validateFileOpt } from '../../../file_guard.js'
import { inputPathBaseList, resolveExistingInput } from '../../input-paths.js'
import { fileFingerprint } from '../../../foundation/scripts.js'
import { errorMessage } from '../../../foundation/json.js'
import { slipFixPath } from '../../../foundation/output/parse.js'
import type { HeadlessDeps, HeadlessOpts, ScriptFileInfo } from '../types.js'

export interface HeadlessPaths {
  outdirArg: string | null
  outdirWsl: string | null
  outdirWin: string
  scriptFileInfo: ScriptFileInfo | null
  fileOpt: string | undefined
  fileLooksPython: boolean
  inputFileInfo: unknown
  script: string
}

export function resolveHeadlessPaths(opts: HeadlessOpts, deps: HeadlessDeps): HeadlessPaths {
  // outdir 同时收 WSL 路径（/home/…、/mnt/d/…）与 Windows 路径：Node 侧用 outdirWsl 读写，
  // Blender 侧用 outdirWin（/home/… → \\wsl.localhost\<distro>\home\…）。原样塞给 Windows 的
  // blender.exe 会把 '/home/x' 当相对盘根，静默写到 C:\home\x。
  const outdirArg = opts.outdir ? slipFixPath(String(opts.outdir), null) : null
  const outdirWsl = outdirArg ? winToWsl(outdirArg) : null
  const outdirWin = outdirArg ? wslToWin(outdirArg) : WIN_TMP
  // scriptFile= 显式收 .py；file= 传 .py 时自动改当脚本，否则 file= 是 .blend
  let scriptFileInfo: ScriptFileInfo | null = null
  let script = opts.script ? String(opts.script) : ''
  // 相对路径按 workdir → 会话工作区 → 工作区 env → Gateway cwd 解析，并在起进程之前校验存在性；
  // 会话工作区由工具层显式传入（workspace），因为本机 Gateway 进程里那三个 env 是空的。
  const bases = inputPathBaseList(opts.workdir, process.env, opts.workspace)
  // 空串/类型错在这里显式报错：直连 /headless 的兜底，工具端另有 ALIAS 拦截。
  let fileOpt = validateFileOpt(opts.file)
  const fileLooksPython = !!(fileOpt && /\.py$/i.test(String(fileOpt)))
  if (opts.scriptFile || fileLooksPython) {
    const given = String(opts.scriptFile || fileOpt)
    const absolute = resolveExistingInput(given, bases, opts.scriptFile ? 'script_file' : 'file')
    try {
      const rp = deps.readScriptPath(absolute)
      script = fs.readFileSync(rp.wsl, 'utf8')
      scriptFileInfo = {
        given: given,
        resolved: rp.win,
        bytes: script.length,
        auto_from_file: !opts.scriptFile && fileLooksPython,
      }
    } catch (e) {
      throw Object.assign(
        new Error('读不到脚本文件：' + given + ' —— ' + errorMessage(e).slice(0, 160)),
        {
          hint: 'scriptFile 用 .py 路径（Windows D:\\… 或 WSL /home/… 都行）；file= 是 .blend',
        },
      )
    }
  }
  // .blend 也必须在起进程之前存在：否则要等 Blender 起来才报 Cannot read file。
  // 解析结果写回 fileOpt，下游 spawn 参数因此拿到绝对路径。
  if (fileOpt && !fileLooksPython) fileOpt = resolveExistingInput(String(fileOpt), bases, 'file')
  // inputFile 指纹：探针跑的是 02:55 版、04:07 才发现文件已被重存，等于白跑一轮。
  // 必须在 fileLooksPython 之后（否则 TDZ ReferenceError）。
  const inputFileInfo =
    fileOpt && !fileLooksPython
      ? fileFingerprint(wslToWin(String(fileOpt)), winToWsl(String(fileOpt)))
      : describeMissingInput(fileOpt, fileLooksPython) // null → {given,opened,reason}；形态已冻结
  return {
    outdirArg,
    outdirWsl,
    outdirWin,
    scriptFileInfo,
    fileOpt,
    fileLooksPython,
    inputFileInfo,
    script,
  }
}
