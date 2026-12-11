// 三层作用域（Session 树 → Workspace → Global）的 Trace 统一配置与策略求值器（#78）。
//
// 所有配置统一持久化在 ~/.dsh/dsh-blender.trace.json（原子写入 + .bak），
// 彻底移除环境变量 DSH_BLENDER_TRACE 与 dsh-blender.config.json 中的 trace 键。
// 面板修改后立即热生效，无需重启 Gateway；切回 inherit 即移除该层覆写。

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CFG } from '../../config.js'
import { isRecord } from '../../foundation/json.js'
import { sanitizeSessionId } from '../../http/trace.js'
import type { TraceMode } from '../../http/trace.js'

export const TRACE_LEVELS = ['off', 'metrics', 'diagnostic', 'full'] as const
export type TraceLevel = (typeof TRACE_LEVELS)[number]
export type TraceScopeLevel = 'inherit' | TraceLevel
export type TraceScope = 'global' | 'workspace' | 'session'

export interface TraceGlobalConfig {
  level: TraceLevel
  dir: string
  errorsOnly: boolean
}

export interface TraceWorkspaceConfig {
  level?: TraceScopeLevel
  dir?: string | null
  errorsOnly?: boolean
}

export interface TraceSessionConfig {
  level?: TraceScopeLevel
  errorsOnly?: boolean
  updatedAt: string
}

export interface TraceConfigFile {
  version: 1
  global: TraceGlobalConfig
  workspaces: Record<string, TraceWorkspaceConfig>
  sessions: Record<string, TraceSessionConfig>
}

export interface TraceResolveContext {
  rootSessionId?: string | null
  workspace?: string | null
}

export interface ResolvedTracePolicy {
  level: TraceLevel
  errorsOnly: boolean
  dir: string
  sessionDir: string | null
  source: 'session' | 'workspace' | 'global' | 'default'
  dirSource: 'workspace' | 'global'
}

export interface TraceUpdatePatch {
  scope: TraceScope
  target?: string | null
  level?: unknown
  dir?: string | null
  errorsOnly?: boolean | null
}

export interface TraceUpdateResult {
  ok: boolean
  config: TraceConfigFile | null
  file: string
  backup: string | null
  error: string | null
}

const SESSION_MAX_AGE_MS = 30 * 86400 * 1000
const SESSION_MAX_ENTRIES = 200

export function defaultTraceConfigFile(): string {
  return path.join(os.homedir(), '.dsh', 'dsh-blender.trace.json')
}

export function defaultTraceDir(): string {
  return path.join(CFG.workDirWsl, 'trace')
}

export function parseTraceLevel(raw: unknown): TraceLevel | null {
  if (raw === undefined || raw === null) return null
  const s = String(raw).trim().toLowerCase()
  if (s === 'off' || s === '0' || s === 'false') return 'off'
  if (s === 'metrics' || s === '1' || s === 'true' || s === 'on') return 'metrics'
  if (s === 'diagnostic' || s === 'verbose') return 'diagnostic'
  if (s === 'full') return 'full'
  return null
}

export function parseScopeLevel(raw: unknown): TraceScopeLevel | null {
  if (raw === undefined || raw === null) return null
  const s = String(raw).trim().toLowerCase()
  if (s === 'inherit') return 'inherit'
  return parseTraceLevel(s)
}

export function toLegacyTraceMode(level: TraceLevel): TraceMode {
  if (level === 'off') return 'off'
  if (level === 'metrics') return '1'
  return 'verbose'
}

export function normalizeWorkspaceKey(ws: string): string {
  let s = String(ws || '')
    .trim()
    .replace(/\\/g, '/')
  if (!s) return ''
  while (s.length > 1 && s.endsWith('/') && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.slice(0, -1)
  }
  return s
}

export function workspaceSlug(ws: string | null | undefined): string {
  const norm = ws ? normalizeWorkspaceKey(ws) : ''
  if (!norm) return '_default'
  const base = path.posix
    .basename(norm)
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
  const prefix = (base || 'ws').slice(0, 32)
  const hash = crypto.createHash('sha256').update(norm.toLowerCase()).digest('hex').slice(0, 8)
  return `${prefix}_${hash}`
}

export function pruneTraceSessions(
  sessions: Record<string, TraceSessionConfig>,
  nowMs: number = Date.now(),
): Record<string, TraceSessionConfig> {
  const fresh: Array<[string, TraceSessionConfig, number]> = []
  for (const [key, entry] of Object.entries(sessions)) {
    if (!entry || typeof entry !== 'object') continue
    const ts = Date.parse(String(entry.updatedAt || ''))
    const timeMs = Number.isFinite(ts) ? ts : 0
    if (timeMs > 0 && nowMs - timeMs > SESSION_MAX_AGE_MS) continue
    fresh.push([key, entry, timeMs])
  }
  fresh.sort((a, b) => b[2] - a[2])
  const out: Record<string, TraceSessionConfig> = {}
  for (const [key, entry] of fresh.slice(0, SESSION_MAX_ENTRIES)) {
    out[key] = entry
  }
  return out
}

function defaultConfig(fallbackDir: string): TraceConfigFile {
  return {
    version: 1,
    global: { level: 'off', dir: fallbackDir, errorsOnly: false },
    workspaces: {},
    sessions: {},
  }
}

function normalizeWorkspaces(raw: unknown): Record<string, TraceWorkspaceConfig> {
  const out: Record<string, TraceWorkspaceConfig> = {}
  if (!isRecord(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    const key = normalizeWorkspaceKey(k)
    if (!key || !isRecord(v)) continue
    const item: TraceWorkspaceConfig = {}
    const lvl = parseScopeLevel(v.level)
    if (lvl) item.level = lvl
    if (typeof v.dir === 'string' && v.dir.trim()) item.dir = v.dir.trim()
    else if (v.dir === null) item.dir = null
    if (typeof v.errorsOnly === 'boolean') item.errorsOnly = v.errorsOnly
    out[key] = item
  }
  return out
}

function normalizeSessions(raw: unknown): Record<string, TraceSessionConfig> {
  const out: Record<string, TraceSessionConfig> = {}
  if (!isRecord(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    const key = sanitizeSessionId(k)
    if (!key || !isRecord(v)) continue
    const item: TraceSessionConfig = {
      updatedAt:
        typeof v.updatedAt === 'string' && v.updatedAt ? v.updatedAt : new Date(0).toISOString(),
    }
    const lvl = parseScopeLevel(v.level)
    if (lvl) item.level = lvl
    if (typeof v.errorsOnly === 'boolean') item.errorsOnly = v.errorsOnly
    out[key] = item
  }
  return out
}

export function readTraceConfig(
  file: string = defaultTraceConfigFile(),
  fallbackDir: string = defaultTraceDir(),
): TraceConfigFile {
  const base = defaultConfig(fallbackDir)
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(parsed)) return base
    const g = isRecord(parsed.global) ? parsed.global : {}
    const level = parseTraceLevel(g.level) ?? 'off'
    const dir = typeof g.dir === 'string' && g.dir.trim() ? g.dir.trim() : fallbackDir
    const errorsOnly = g.errorsOnly === true
    return {
      version: 1,
      global: { level, dir, errorsOnly },
      workspaces: normalizeWorkspaces(parsed.workspaces),
      sessions: normalizeSessions(parsed.sessions),
    }
  } catch {
    return base
  }
}

export function resolveTracePolicy(
  cfg: TraceConfigFile,
  ctx: TraceResolveContext = {},
): ResolvedTracePolicy {
  const wsKey = ctx.workspace ? normalizeWorkspaceKey(ctx.workspace) : ''
  const wsCfg = wsKey ? cfg.workspaces[wsKey] : undefined
  const sessKey = ctx.rootSessionId ? sanitizeSessionId(ctx.rootSessionId) : ''
  const sessCfg = sessKey ? cfg.sessions[sessKey] : undefined

  let level: TraceLevel = cfg.global.level
  let source: ResolvedTracePolicy['source'] =
    cfg.global.level === 'off' && !cfg.global.errorsOnly ? 'default' : 'global'
  if (wsCfg?.level && wsCfg.level !== 'inherit') {
    level = wsCfg.level
    source = 'workspace'
  }
  if (sessCfg?.level && sessCfg.level !== 'inherit') {
    level = sessCfg.level
    source = 'session'
  }

  let errorsOnly = cfg.global.errorsOnly
  if (typeof wsCfg?.errorsOnly === 'boolean') errorsOnly = wsCfg.errorsOnly
  if (typeof sessCfg?.errorsOnly === 'boolean') errorsOnly = sessCfg.errorsOnly

  const customDir = typeof wsCfg?.dir === 'string' && wsCfg.dir.trim() ? wsCfg.dir.trim() : ''
  const dir = customDir || path.join(cfg.global.dir, workspaceSlug(wsKey || null))
  const dirSource: ResolvedTracePolicy['dirSource'] = customDir ? 'workspace' : 'global'
  const sessionDir = sessKey ? path.join(dir, sessKey) : null
  return { level, errorsOnly, dir, sessionDir, source, dirSource }
}

function applyGlobalPatch(cfg: TraceConfigFile, patch: TraceUpdatePatch): string | null {
  if (patch.level !== undefined) {
    const parsed = parseTraceLevel(patch.level)
    if (!parsed) return 'global level must be off | metrics | diagnostic | full'
    cfg.global.level = parsed
  }
  if (patch.dir !== undefined) {
    const dir = typeof patch.dir === 'string' ? patch.dir.trim() : ''
    if (!dir) return 'global dir must be a non-empty path'
    cfg.global.dir = dir
  }
  if (patch.errorsOnly !== undefined) cfg.global.errorsOnly = Boolean(patch.errorsOnly)
  return null
}

function applyWorkspacePatch(cfg: TraceConfigFile, patch: TraceUpdatePatch): string | null {
  const key = patch.target ? normalizeWorkspaceKey(patch.target) : ''
  if (!key) return 'workspace target is required'
  const next: TraceWorkspaceConfig = { ...(cfg.workspaces[key] || {}) }
  if (patch.level !== undefined) {
    const parsed = parseScopeLevel(patch.level)
    if (!parsed) return 'workspace level must be inherit | off | metrics | diagnostic | full'
    if (parsed === 'inherit') delete next.level
    else next.level = parsed
  }
  if (patch.dir !== undefined) {
    const dir = typeof patch.dir === 'string' ? patch.dir.trim() : ''
    if (!dir) delete next.dir
    else next.dir = dir
  }
  if (patch.errorsOnly !== undefined) {
    if (patch.errorsOnly === null) delete next.errorsOnly
    else next.errorsOnly = Boolean(patch.errorsOnly)
  }
  if (!next.level && !next.dir && next.errorsOnly === undefined) delete cfg.workspaces[key]
  else cfg.workspaces[key] = next
  return null
}

function applySessionPatch(
  cfg: TraceConfigFile,
  patch: TraceUpdatePatch,
  now: Date,
): string | null {
  const rawTarget = String(patch.target || '').trim()
  if (!rawTarget) return 'session target is required'
  const key = sanitizeSessionId(rawTarget)
  const next: TraceSessionConfig = {
    ...(cfg.sessions[key] || {}),
    updatedAt: now.toISOString(),
  }
  if (patch.level !== undefined) {
    const parsed = parseScopeLevel(patch.level)
    if (!parsed) return 'session level must be inherit | off | metrics | diagnostic | full'
    if (parsed === 'inherit') delete next.level
    else next.level = parsed
  }
  if (patch.errorsOnly !== undefined) {
    if (patch.errorsOnly === null) delete next.errorsOnly
    else next.errorsOnly = Boolean(patch.errorsOnly)
  }
  if (!next.level && next.errorsOnly === undefined) delete cfg.sessions[key]
  else cfg.sessions[key] = next
  return null
}

export function updateTraceConfig(
  patch: TraceUpdatePatch,
  opts: { file?: string; fallbackDir?: string; now?: Date } = {},
): TraceUpdateResult {
  const file = opts.file || defaultTraceConfigFile()
  const fallbackDir = opts.fallbackDir || defaultTraceDir()
  const now = opts.now ?? new Date()
  const fail = (error: string): TraceUpdateResult => ({
    ok: false,
    config: null,
    file,
    backup: null,
    error,
  })
  if (patch.scope !== 'global' && patch.scope !== 'workspace' && patch.scope !== 'session') {
    return fail('scope must be global | workspace | session')
  }
  const cfg = readTraceConfig(file, fallbackDir)
  const err =
    patch.scope === 'global'
      ? applyGlobalPatch(cfg, patch)
      : patch.scope === 'workspace'
        ? applyWorkspacePatch(cfg, patch)
        : applySessionPatch(cfg, patch, now)
  if (err) return fail(err)
  cfg.sessions = pruneTraceSessions(cfg.sessions, now.getTime())
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    let backup: string | null = null
    if (fs.existsSync(file)) {
      const prevBytes = fs.readFileSync(file, 'utf8')
      if (prevBytes) {
        backup = file + '.bak'
        fs.writeFileSync(backup, prevBytes, 'utf8')
      }
    }
    const tmp = file + '.tmp-' + String(process.pid)
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, file)
    return { ok: true, config: cfg, file, backup, error: null }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

export function tracePanelPayload(
  cfg: TraceConfigFile,
  ctx: TraceResolveContext,
  wired: boolean,
  file: string = defaultTraceConfigFile(),
): Record<string, unknown> {
  const effective = resolveTracePolicy(cfg, ctx)
  const wsKey = ctx.workspace ? normalizeWorkspaceKey(ctx.workspace) : ''
  const sessKey = ctx.rootSessionId ? sanitizeSessionId(ctx.rootSessionId) : ''
  return {
    context: {
      session_id: sessKey || null,
      workspace: wsKey || null,
    },
    config: {
      global: cfg.global,
      workspace: wsKey ? cfg.workspaces[wsKey] || null : null,
      session: sessKey ? cfg.sessions[sessKey] || null : null,
    },
    effective,
    levels: [...TRACE_LEVELS],
    file,
    wired,
    writable: wired,
    // 过渡期兼容旧面板读取口径（将在后续面板重构切片移除）
    mode: toLegacyTraceMode(effective.level),
    source: effective.source,
    locked: false,
    lock_env: null,
    lock_value: null,
    write_target: file,
    write_target_exists: fs.existsSync(file),
    trace_dir: effective.dir,
    note: '改完立即生效，无需重启 Gateway',
  }
}
