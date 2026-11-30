// Which write requests skip the write gate — one table plus one interpreter.
//
// Each route used to spell the decision itself: `isReadOnly('/x', op) ? null : leaseGate(payload)`
// plus a private exception in /worker (isolated) and /act (py with a caller). Changing one skip
// rule meant editing eight files, and no single place could answer "which requests never reach
// the gate?". Now the exceptions are data and the predicate has exactly one definition; the
// routes only ask whether the gate applies.
//
// Default is "gate it": an unknown path, an unknown op, or a missing rule all fall through to the
// lease/session gate. Skipping is the exception and must be stated here.
//
// The read-only op table lives here too, moved verbatim out of lease.ts: the table answers "which
// ops never touch the live scene", SKIP_RULES answers "which requests skip for a different
// reason", and shouldGateWrite is the only place that combines them. lease.ts needs neither, so
// the dependency runs one way only: write-gate → write-skip.

import { PLAN_READ_ONLY_OPS } from '../catalog/data.js'
import { currentCaller } from './caller.js'

type Payload = Record<string, unknown> | null | undefined

/** 只读 op：即便别人持有租约也放行（否则连"看看现状"都会被挡） */
export const READ_ONLY_OPS: Record<string, string[]> = {
  '/perf': ['status', 'help'],
  '/loop': ['status', 'board', 'help'],
  '/opt': ['opt_analyze', 'analyze', 'help'],
  '/plan': PLAN_READ_ONLY_OPS,
  '/worker': ['status', 'list', 'see', 'ping'],
  '/txn': ['list', 'marks', 'help', 'edit_status'],
  '/preset': ['list', 'get', 'help'],
  // v0.9.3：wait 只是"阻塞读"，kill 只作用于作业自己的子进程（不碰 live 场景）——
  // 它们不该被别的会话的写租约挡住（否则"我的作业我收不回来"）。
  '/job': ['status', 'collect', 'list', 'wait', 'kill'],
}

/** Does this `path` + `op` never touch the live scene (so the lease has nothing to protect)? */
export function isReadOnly(path: string, op: unknown): boolean {
  const list = READ_ONLY_OPS[path]
  return !!(list && list.indexOf(String(op)) >= 0)
}

/**
 * path → "this request does not touch the live scene" predicate.
 *
 * Only two routes need a rule beyond the read-only op table:
 * - /act: a py call with a caller is authorized and queued once in beginPy (it holds the py lock
 *   and honours wait_ms). Going through leaseGate first returns py_busy/scope_required before the
 *   wait, which is why the old route skipped it. Legacy clients without a caller keep the lease.
 * - /worker: isolated work runs in its own subprocess/temp kernel, so it never touches the live
 *   scene the lease protects.
 */
const SKIP_RULES: Record<string, (payload: Record<string, unknown>) => boolean> = {
  '/act': (payload) => payload.py === true && currentCaller() !== null,
  '/worker': (payload) => payload.isolated === true,
}

/** True when this request must pass the write gate. False = the route may proceed directly. */
export function shouldGateWrite(path: string, payload?: Payload): boolean {
  const body = (payload || {}) as Record<string, unknown>
  const skip = Object.prototype.hasOwnProperty.call(SKIP_RULES, path) ? SKIP_RULES[path] : null
  if (skip && skip(body)) return false
  return !isReadOnly(path, body.op)
}

/** The paths that skip the gate for reasons other than a read-only op (tests assert this set). */
export const SKIP_RULE_PATHS: string[] = Object.keys(SKIP_RULES)
