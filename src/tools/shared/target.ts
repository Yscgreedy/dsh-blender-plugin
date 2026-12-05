/**
 * First-class `target` abstraction shared across blender_session, blender_tx,
 * blender_see, and blender_py.
 *
 * Accepted forms:
 *   - undefined / "" / "gui"  → active GUI session
 *   - "gui:<instance_id>"     → specific GUI Blender instance
 *   - "worker"                → default warm headless worker ("default")
 *   - "worker:<name>"         → named warm headless worker
 *   - "file:<path>"           → local .blend file lane
 */
import { toolError } from '../errors.js'
import type { ToolFailure } from '../errors.js'

export type TargetKind = 'gui' | 'worker' | 'file'

export type ParsedTarget =
  | { kind: 'gui'; instanceId?: string; raw: string }
  | { kind: 'worker'; session: string; raw: string }
  | { kind: 'file'; path: string; raw: string }

export type TargetParseResult =
  { ok: true; target: ParsedTarget } | { ok: false; failure: ToolFailure }

function allowedHint(allowedKinds: readonly TargetKind[]): string {
  const parts: string[] = []
  if (allowedKinds.includes('gui')) parts.push('gui | gui:<instance_id>')
  if (allowedKinds.includes('worker')) parts.push('worker | worker:<name>')
  if (allowedKinds.includes('file')) parts.push('file:<path>')
  return parts.join(' | ')
}

function rejectTarget(
  raw: string,
  reason: string,
  allowedKinds: readonly TargetKind[],
): TargetParseResult {
  return {
    ok: false,
    failure: toolError(
      'invalid_params',
      '无效 target：' + reason + (raw ? '（收到 ' + raw + '）' : ''),
      '允许的 target：' + allowedHint(allowedKinds),
    ),
  }
}

export function parseTarget(
  raw: unknown,
  allowedKinds: readonly TargetKind[] = ['gui', 'worker'],
): TargetParseResult {
  const value = raw === undefined || raw === null ? '' : String(raw).trim()
  let parsed: ParsedTarget
  if (!value || value === 'gui') {
    parsed = { kind: 'gui', raw: value || 'gui' }
  } else if (value.startsWith('gui:')) {
    const instanceId = value.slice(4).trim()
    if (!instanceId) return rejectTarget(value, 'gui: 后面必须提供 instance_id', allowedKinds)
    parsed = { kind: 'gui', instanceId, raw: value }
  } else if (value === 'worker') {
    parsed = { kind: 'worker', session: 'default', raw: value }
  } else if (value.startsWith('worker:')) {
    const session = value.slice(7).trim()
    if (!session) return rejectTarget(value, 'worker: 后面必须提供会话名', allowedKinds)
    parsed = { kind: 'worker', session, raw: value }
  } else if (value.startsWith('file:')) {
    const filePath = value.slice(5).trim()
    if (!filePath) return rejectTarget(value, 'file: 后面必须提供 .blend 路径', allowedKinds)
    parsed = { kind: 'file', path: filePath, raw: value }
  } else {
    return rejectTarget(value, '无法识别的前缀', allowedKinds)
  }

  if (!allowedKinds.includes(parsed.kind)) {
    return rejectTarget(value, '当前工具不支持 target=' + parsed.kind, allowedKinds)
  }
  return { ok: true, target: parsed }
}

export function formatTarget(target: ParsedTarget): string {
  if (target.kind === 'gui') {
    return target.instanceId ? 'gui:' + target.instanceId : 'gui'
  }
  if (target.kind === 'worker') {
    return target.session === 'default' ? 'worker' : 'worker:' + target.session
  }
  return 'file:' + target.path
}
