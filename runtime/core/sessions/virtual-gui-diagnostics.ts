// virtual-gui 启动失败的诊断字段（Case 08 / #31 PR2）。
//
// 从 virtual-gui.ts 拆出来守 600 行预算：这里只有「把失败说清楚」的纯派生逻辑，
// 不 start、不 stop、不碰会话表 —— 诊断字段永远不是第二条启动路径。
//
// 两处现场：
//   1) helper 的 ACL 失败：provider 只回一句 "cannot start the hidden-desktop helper"，
//      分不清文件不在 / 被 ACL 拦 / 平台不对 —— 这里补 helper 解析事实 + errno + 可照做的提示；
//   2) 30 s 启动超时：只有 "did not connect within Nms"，看不出预算、已等时长和 provider ——
//      这里补一份 handshake 读数。
// 约束：stage / code / root_cause / fix 一律沿用上游给的值，只**叠加** evidence。
import fs from 'node:fs'
import { AVAILABILITY_STAGES, availabilityFailure } from '../availability.js'
import type { AvailabilityFailure, AvailabilityStage } from '../availability.js'
import { isRecord } from '../../foundation/json.js'
import { resolveHiddenDesktopHelper } from '../../display/helper-path.js'
import type { DisplayCapabilities, DisplayInstance } from '../../display/types.js'
import { awaitProcessGone, ORPHAN_WAIT_MS } from './orphan-check.js'
import type { SessionCleanup } from './types.js'
import { CFG } from '../../config.js'

function stageOf(value: unknown): AvailabilityStage {
  const text = String(value || '')
  return (AVAILABILITY_STAGES as readonly string[]).includes(text)
    ? (text as AvailabilityStage)
    : 'spawn'
}

/** 权限类 errno：helper 的 ACL 失败在 spawn 事件里就是这个形状（Case 08）。 */
const ACL_ERRNOS = ['EPERM', 'EACCES']

/** provider 自己的业务码（helper_spawn_failed / helper_missing / provider_timeout…）。 */
function providerCodeOf(error: unknown): string | null {
  const direct = (error as { code?: unknown } | null | undefined)?.code
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  return null
}

/**
 * errno 级别的 code（EPERM / EACCES / ENOENT…）。
 *
 * provider 的 code 是业务码（helper_spawn_failed），errno 通常只在消息或事件里 ——
 * helper ACL 失败要能说清"是权限"，靠的就是这一个字段。
 */
function errnoOf(error: unknown): string | null {
  const direct = String(providerCodeOf(error) || '')
  if (/^(E[A-Z]{2,}|UNKNOWN)$/.test(direct)) return direct
  const message = error instanceof Error ? error.message : String(error ?? '')
  const hit = /\b(E[A-Z]{2,}|UNKNOWN)\b/.exec(message + ' ' + direct)
  return hit ? hit[1] : null
}

/**
 * Case 08 的 helper ACL 失败：一句 "cannot start the hidden-desktop helper" 分不清
 * 「文件不在」「被 ACL 拦」「平台不对」。这里补一句能照做的提示；非权限错误返回 null。
 */
function aclHint(errno: string | null): string | null {
  if (!errno || !ACL_ERRNOS.includes(errno)) return null
  return (
    'the helper image could not be executed (' +
    errno +
    '): an extracted .exe that inherited a deny-ACL is the usual cause (a sandboxed archive ' +
    'extraction leaves a Low-labelled image next to a Medium-running Gateway). Re-extract the ' +
    'helper under a directory this user owns, or grant read+execute (icacls "<helper>" /grant ' +
    '%USERNAME%:(RX)), then retry'
  )
}

/**
 * helper 的只读现场事实：解析到哪个文件、在不在、多大、可不可执行。
 *
 * 只读：不复制、不 chmod、不改 ACL —— 诊断字段不能变成第二条启动路径。
 */
function helperDiagnostics(): Record<string, unknown> {
  const resolved = resolveHiddenDesktopHelper({ configPath: CFG.hiddenDesktopHelper })
  const file = resolved.path
  let exists = false
  let executable: boolean | null = null
  let bytes: number | null = null
  if (file) {
    try {
      const stat = fs.statSync(file)
      exists = stat.isFile()
      bytes = stat.size
      executable = process.platform === 'win32' ? exists : (stat.mode & 0o111) !== 0
    } catch {
      exists = false
    }
  }
  return {
    path: file,
    source: resolved.source,
    exists,
    executable,
    bytes,
    checked: resolved.checked,
    detail: resolved.detail,
  }
}

export function providerFailure(
  error: unknown,
  capability: DisplayCapabilities,
): AvailabilityFailure {
  const errno = errnoOf(error)
  const diagnosis = {
    platform: capability.platform,
    provider: capability.provider,
    provider_implemented: capability.provider_implemented,
    helper: helperDiagnostics(),
    provider_code: providerCodeOf(error),
    errno,
    acl_hint: aclHint(errno),
  }
  if (error instanceof Error && 'view' in error && typeof error.view === 'function') {
    const view = (error as unknown as { view: () => unknown }).view()
    if (isRecord(view)) {
      return availabilityFailure({
        stage: stageOf(view.stage),
        code: String(view.code || 'provider_start_failed'),
        rootCause: String(view.root_cause || error.message || 'the display provider failed'),
        fix: String(view.fix || 'inspect the provider error and retry'),
        fallback: {
          kind: 'unavailable',
          summary: 'virtual-gui did not start; no Blender process was left behind',
        },
        evidence: { ...(isRecord(view.evidence) ? view.evidence : {}), ...diagnosis },
      })
    }
  }
  return availabilityFailure({
    stage: 'spawn',
    code: 'provider_start_failed',
    rootCause: error instanceof Error ? error.message : String(error),
    fix: 'inspect the Gateway log and the display prerequisites, then retry',
    fallback: {
      kind: 'unavailable',
      summary: 'virtual-gui did not start; no Blender process was left behind',
    },
    evidence: diagnosis,
  })
}

/**
 * 握手没等到的附加字段（Case 08 的 30 s 启动超时）。
 *
 * 预算多少、实际等了多久、差多少、哪个 provider/实例 —— 不加这些，现场只能看到
 * "did not connect within Nms"，看不出是预算太短还是 Blender 根本没起来。
 * stage / code 一律沿用握手层的值：诊断字段不动既有语义。
 */
export function handshakeDiagnostics(
  failure: AvailabilityFailure,
  ctx: { instanceId: string; display: DisplayInstance; budgetMs: number; waitedMs: number },
): AvailabilityFailure {
  const waited = Math.max(0, Math.round(ctx.waitedMs))
  return {
    ...failure,
    evidence: {
      ...(isRecord(failure.evidence) ? failure.evidence : {}),
      handshake: {
        instanceId: ctx.instanceId,
        budget_ms: ctx.budgetMs,
        waited_ms: waited,
        remaining_ms: Math.max(0, ctx.budgetMs - waited),
        provider: ctx.display.provider,
        display: ctx.display.display,
        pid: ctx.display.pid,
      },
    },
  }
}

/**
 * 停完之后的进程清理回执（#31 PR2）。
 *
 * provider 没有 pid（测试替身、某些平台实现）时 verdict=unknown —— 那是 degraded，
 * 不是「干净」：没有可核对的进程，就不能替它作证。
 */
export async function verifyCleanup(display: DisplayInstance | null): Promise<SessionCleanup> {
  const report = await awaitProcessGone(display ? display.pid : null, { timeoutMs: ORPHAN_WAIT_MS })
  return {
    pid: report.pid,
    verdict: report.verdict,
    alive: report.alive,
    orphans: report.orphans,
    waited_ms: report.waited_ms,
    at: Date.now(),
    detail: report.detail,
  }
}
