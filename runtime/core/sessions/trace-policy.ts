// 会话调用统计（trace）的人的开关面。
//
// 为什么要有这一层（2026-12-05 现场）：trace 原来只有一个入口 —— 环境变量
// DSH_BLENDER_TRACE。而 DSH 宿主的 env 分层加载器把整个 DSH_ 前缀当 bootstrap-only，
// 往 ~/.dsh/.env 写一行就让宿主启动期抛 DesktopHostFatalError。于是「最自然的打开方式」
// 恰好是唯一会炸的那条。现在人可以在 Blender 会话面板里直接切：面板写配置文件，
// Gateway 立刻换掉 recorder，重启与否都不影响下一次调用被记录。
//
// 优先级与 runtime/config.ts 的三段式一致：**启动环境 → 配置文件 trace → off**。
// 环境变量在时面板只显示、不改（写了也会被 env 盖掉，那是撒谎）；改的是配置文件，
// 与 consent 策略面板同一条纪律：只写一个键、先留 .bak、只答回环来源。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONFIG_FILES, CFG } from '../../config.js'
import { isRecord } from '../../foundation/json.js'
import { parseTraceMode } from '../../http/trace.js'
import type { TraceMode } from '../../http/trace.js'

/** 面板可选的三个档位（off / 1 / verbose）；未知值一律当 off。 */
export const TRACE_MODES = ['off', '1', 'verbose'] as const

export interface TraceSettingView {
  /** 当前生效模式。 */
  mode: TraceMode
  /** env:NAME | file:<path> | default */
  source: string
  /** 环境变量是否钉住了这个开关（钉住时面板只显示，不提供写入）。 */
  locked: boolean
  lockEnv: string | null
  lockValue: string | null
  /** 面板能不能改（= 没有被环境变量钉住）。 */
  writable: boolean
  /** 写配置文件时落在哪个文件。 */
  writeTarget: string
  writeTargetExists: boolean
  /** 数据落在哪个目录（<workDir>/trace）。 */
  traceDir: string
  /** 一行给人看的说明。 */
  note: string
}

/** HTTP / 面板线格式（snake_case，与 consentPanel().policy 口径一致）。 */
export function tracePanelPayload(view: TraceSettingView, wired: boolean): Record<string, unknown> {
  return {
    mode: view.mode,
    source: view.source,
    locked: view.locked,
    lock_env: view.lockEnv,
    lock_value: view.lockValue,
    writable: view.writable,
    write_target: view.writeTarget,
    write_target_exists: view.writeTargetExists,
    trace_dir: view.traceDir,
    note: view.note,
    wired,
  }
}

const TRACE_ENV = 'DSH_BLENDER_TRACE'

/** 配置文件写入目标，按人最容易找到的顺序（与 consent 策略同一个口径）。 */
export function traceWriteTarget(env: NodeJS.ProcessEnv = process.env): {
  file: string
  exists: boolean
} {
  const configured = String(env.DSH_BLENDER_CONFIG || '').trim()
  if (configured) return { file: configured, exists: fs.existsSync(configured) }
  for (const file of CONFIG_FILES) {
    if (fs.existsSync(file)) return { file, exists: true }
  }
  return { file: path.join(os.homedir(), '.dsh', 'dsh-blender.config.json'), exists: false }
}

function fileTraceMode(file: string): TraceMode | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(parsed)) return null
    const raw = parsed.trace
    const value = isRecord(raw) ? raw.mode : raw
    const text = value === undefined || value === null ? '' : String(value).trim()
    if (!text) return null
    return parseTraceMode(text)
  } catch {
    return null
  }
}

/**
 * 当前状态（面板显示用）。
 *
 * 以**文件里写的**为准展示，而不是进程内已经换过的 recorder —— 面板必须显示
 * 「下次重启后还在不在」，而不是「这一次进程里临时是什么」。
 */
export function traceSettingView(
  fallback: TraceMode = CFG.trace.mode,
  env: NodeJS.ProcessEnv = process.env,
): TraceSettingView {
  const raw = String(env[TRACE_ENV] || '').trim()
  const target = traceWriteTarget(env)
  const traceDir = path.join(CFG.workDirWsl, 'trace')
  if (raw) {
    const mode = parseTraceMode(raw)
    return {
      mode,
      source: 'env:' + TRACE_ENV,
      locked: true,
      lockEnv: TRACE_ENV,
      lockValue: mode,
      writable: false,
      writeTarget: target.file,
      writeTargetExists: target.exists,
      traceDir,
      note:
        TRACE_ENV +
        ' 已由启动环境设置：面板只读。该变量写进 .env 会让宿主启动失败，只能 export 后启动',
    }
  }
  const fileMode = fileTraceMode(target.file)
  if (fileMode !== null) {
    return {
      mode: fileMode,
      source: 'file:' + target.file + ':trace',
      locked: false,
      lockEnv: null,
      lockValue: null,
      writable: true,
      writeTarget: target.file,
      writeTargetExists: target.exists,
      traceDir,
      note: '改完立即生效，无需重启 Gateway',
    }
  }
  return {
    mode: parseTraceMode(fallback),
    source: CFG.trace.source || 'default',
    locked: false,
    lockEnv: null,
    lockValue: null,
    writable: true,
    writeTarget: target.file,
    writeTargetExists: target.exists,
    traceDir,
    note: '改完立即生效，无需重启 Gateway',
  }
}

export interface TraceSetResult {
  ok: boolean
  mode: TraceMode | null
  file: string
  backup: string | null
  previous: string | null
  created: boolean
  error: string | null
}

/**
 * 把 trace 一个键写进配置文件；其余内容一字不动，写前留 .bak。
 *
 * 不做「自己重载配置」：调用方拿返回值里的 mode 就地换掉 recorder，
 * 这样「面板点了」与「下一次调用被记录」之间没有重启窗口。
 */
export function setTraceMode(mode: unknown, env: NodeJS.ProcessEnv = process.env): TraceSetResult {
  const target = traceWriteTarget(env)
  const text = String(mode ?? '')
    .trim()
    .toLowerCase()
  const parsed: TraceMode | null =
    text === '1' || text === 'verbose' || text === 'off' ? (text as TraceMode) : null
  const base: TraceSetResult = {
    ok: false,
    mode: parsed,
    file: target.file,
    backup: null,
    previous: null,
    created: !target.exists,
    error: null,
  }
  if (!parsed) return { ...base, error: 'mode must be off | 1 | verbose' }
  if (String(env[TRACE_ENV] || '').trim())
    return {
      ...base,
      error: TRACE_ENV + ' is set in the launching environment and overrides this file',
    }
  try {
    fs.mkdirSync(path.dirname(target.file), { recursive: true })
    let current: Record<string, unknown> = {}
    let bytes = ''
    if (fs.existsSync(target.file)) {
      bytes = fs.readFileSync(target.file, 'utf8')
      const json: unknown = bytes.trim() ? JSON.parse(bytes) : {}
      if (!isRecord(json)) return { ...base, error: 'the config file is not a JSON object' }
      current = json
    }
    const prevRaw = current.trace
    const prevValue = isRecord(prevRaw) ? prevRaw.mode : prevRaw
    const previous =
      prevValue === undefined || prevValue === null ? null : String(prevValue).trim() || null
    if (previous !== null && parseTraceMode(previous) === parsed)
      return { ...base, ok: true, previous, created: false }
    let backup: string | null = null
    if (bytes) {
      backup = target.file + '.bak'
      fs.writeFileSync(backup, bytes, 'utf8')
    }
    const next = { ...current, trace: parsed }
    const tmp = target.file + '.tmp-' + String(process.pid)
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, target.file)
    return { ...base, ok: true, previous, backup, created: !bytes }
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) }
  }
}
