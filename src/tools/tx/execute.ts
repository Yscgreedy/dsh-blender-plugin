/** blender_tx 执行层：统一 GUI (/txn) 与 Worker (/worker) 的检查点与回滚。 */
import { asRecord, text } from '../../contracts/dynamic.js'
import { ensureBackend } from '../../host/backend/index.js'
import { backendPost, leasedText } from '../../host/http.js'
import { toolError } from '../errors.js'
import { parseTarget } from '../shared/target.js'
import { executeWorker } from '../shared/worker.js'
import { formatTxn } from './txn-response.js'

const VALID_OPS = [
  'checkpoint',
  'snapshot',
  'rollback',
  'restore',
  'list',
  'checkpoints',
  'prune',
  'mark',
  'revert',
  'marks',
  'drop',
  'help',
] as const

const GUI_OP_MAP: Record<string, string> = {
  checkpoint: 'snapshot',
  snapshot: 'snapshot',
  rollback: 'restore',
  restore: 'restore',
  list: 'list',
  checkpoints: 'list',
  prune: 'prune',
  mark: 'mark',
  revert: 'revert',
  marks: 'marks',
  drop: 'drop',
  help: 'help',
}

function buildGuiTxnArgs(args: Record<string, unknown>): Record<string, unknown> {
  const a: Record<string, unknown> = {}
  if (args.label) a.label = text(args.label)
  if (args.note) a.note = text(args.note)
  if (args.keep) a.keep = Number(args.keep)
  if (args.into) a.into = text(args.into)
  if (typeof args.backup === 'boolean') a.backup = args.backup
  if (args.scope) a.scope = text(args.scope)
  if (args.objects) {
    a.objects = text(args.objects)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return a
}

async function executeGuiTxn(
  port: number,
  op: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!(await ensureBackend(port))) {
    return toolError(
      'backend_unreachable',
      '后端不可用（127.0.0.1:' + String(port) + '）',
      '先让用户打开 Blender 并连接（blender_session action=attach），再重试。',
    )
  }
  const backendOp = GUI_OP_MAP[op] || op
  const r = await backendPost(port, '/txn', { op: backendOp, args: buildGuiTxnArgs(args) }, 300000)
  const lt = leasedText(r)
  if (lt) return { text: lt }
  if (!r || r.ok !== true) {
    return toolError(
      'backend_error',
      'TXN ' + backendOp + ' 失败 · ' + text(r?.error || r?.raw || 'unknown'),
      '用 blender_tx op=list 查看快照',
    )
  }
  return { text: formatTxn(backendOp, asRecord(r.result)) }
}

async function executeWorkerTxn(
  ctx: unknown,
  port: number,
  session: string,
  op: string,
  args: Record<string, unknown>,
  exec?: unknown,
): Promise<unknown> {
  if (op === 'checkpoint' || op === 'snapshot') {
    return executeWorker(
      ctx,
      port,
      { op: 'checkpoint', session, label: args.label, outdir: args.outdir },
      exec,
    )
  }
  if (op === 'rollback' || op === 'restore' || op === 'revert') {
    return executeWorker(ctx, port, { op: 'revert', session, label: args.label }, exec)
  }
  if (op === 'list' || op === 'checkpoints') {
    return executeWorker(ctx, port, { op: 'checkpoints', session, outdir: args.outdir }, exec)
  }
  return toolError(
    'invalid_params',
    'worker target 不支持 tx op=' + op,
    'worker 支持文件级事务：op=checkpoint | rollback | revert | list',
  )
}

export async function executeTx(
  ctx: unknown,
  port: number,
  args: Record<string, unknown>,
  exec?: unknown,
): Promise<unknown> {
  const op = (text(args.op) || 'list').trim()
  if (!(VALID_OPS as readonly string[]).includes(op)) {
    return toolError(
      'invalid_params',
      '未知 blender_tx op：' + op,
      '可用 op：checkpoint | rollback | list | prune | mark | revert | marks | drop | help',
    )
  }
  const targetRes = parseTarget(args.target, ['gui', 'worker'])
  if (!targetRes.ok) return targetRes.failure
  if (targetRes.target.kind === 'worker') {
    return executeWorkerTxn(ctx, port, targetRes.target.session, op, args, exec)
  }
  return executeGuiTxn(port, op, args)
}
